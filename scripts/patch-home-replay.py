"""Patch only replay functions on partsbox; never copy its device credentials.

Run locally. Default is validation-only; --apply installs with an exclusive
backup and a source fingerprint check. Restart remains a separate action.
"""
import argparse
import ast
import hashlib
import json
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
FUNCTIONS = {"persist_records", "restore_records", "emit", "uploader", "main"}
TARGET = "/home/example/.local/bin/home-lan-watch.py"


def merge(source, replacement, functions=FUNCTIONS):
    tree = ast.parse(source)
    lines = source.splitlines(keepends=True)
    patches = []
    present = set()
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name in functions:
            patches.append((node.lineno-1, node.end_lineno, replacement[node.name]+"\n"))
            present.add(node.name)
    if not (functions-{"persist_records", "restore_records"}) <= present:
        raise ValueError("Unexpected live collector structure")
    for start, end, content in sorted(patches, reverse=True):
        lines[start:end] = [content]
    updated = "".join(lines)
    missing = functions-present
    prefix = "\n\n".join(replacement[name] for name in sorted(missing))
    if "STATE_FILE" in replacement and not any(isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id=="STATE_FILE" for t in node.targets) for node in tree.body):
        prefix = replacement["STATE_FILE"]+"\n\n"+prefix
    if prefix:
        updated = updated.replace("def emit(", prefix+"\n\ndef emit(", 1)
    compile(updated, TARGET, "exec")
    # Unrelated function ASTs (including device connection/IP handling) stay exact.
    untouched = lambda text: [ast.dump(n) for n in ast.parse(text).body if isinstance(n, ast.FunctionDef) and n.name not in functions]
    if untouched(source) != untouched(updated):
        raise ValueError("Unrelated function changed")
    return updated


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    mode=parser.add_mutually_exclusive_group()
    mode.add_argument("--router-push", action="store_true", help="Patch cache-only router publisher main, never the router login collector")
    mode.add_argument("--bridge-freshness", action="store_true", help="Patch only VPS router feed freshness reader")
    args = parser.parse_args()
    name = "router-stats-push.py" if args.router_push else "home-lan-watch.py"
    target = "/home/example/.local/bin/"+name
    functions = {"main"} if args.router_push else FUNCTIONS
    if args.bridge_freshness:
        name="relay-tuya-bridge.py"
        target="/usr/local/lib/relay-next/relay-tuya-bridge.py"
        functions={"router_blob"}
    source = (ROOT/"docs/ops"/name).read_text()
    replacement = {}
    for node in ast.parse(source).body:
        if isinstance(node, ast.FunctionDef) and node.name in functions:
            replacement[node.name] = ast.get_source_segment(source, node)
        elif isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id=="STATE_FILE" for t in node.targets):
            replacement["STATE_FILE"] = ast.get_source_segment(source, node)
    ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "example-vps-secondary" if args.bridge_freshness else "partsbox"]
    # Capture live source in memory, never print it or persist secrets locally.
    live = subprocess.check_output(ssh+["cat "+target], text=True, timeout=15)
    updated = merge(live, replacement, functions)
    print(json.dumps({"valid": True, "changed": updated!=live, "functions": sorted(functions)}))
    if not args.apply or updated==live:
        return
    remote = """import hashlib,json,os,pathlib,sys,time
p=json.load(sys.stdin);target=pathlib.Path(p["target"]);old=target.read_bytes()
assert hashlib.sha256(old).hexdigest()==p["fingerprint"], "Source changed; refusing overwrite"
compile(p["source"],str(target),"exec")
backup=target.with_name(target.name+".pre-context-"+str(time.time_ns()))
fd=os.open(backup,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
with os.fdopen(fd,"wb") as out:out.write(old)
next_path=target.with_name(target.name+".context-next")
fd=os.open(next_path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o700)
with os.fdopen(fd,"w") as out:out.write(p["source"]);out.flush();os.fsync(out.fileno())
os.replace(next_path,target)
print(json.dumps({"installed":True,"backup":str(backup)}))
"""
    import shlex
    payload = {"target": target, "fingerprint": hashlib.sha256(live.encode()).hexdigest(), "source": updated}
    subprocess.run(ssh+["python3 -c "+shlex.quote(remote)], input=json.dumps(payload), text=True, check=True, timeout=20)


if __name__ == "__main__":
    main()
