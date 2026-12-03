"""Pinned Samsung LAN controller. Status/discovery never pairs or sends remote keys."""
import base64
from collections import OrderedDict
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET

CONFIG = Path.home() / '.config/tiller-tv.json'
CACHE = Path.home() / '.cache/tiller-tv.json'
SERVICE = 'urn:schemas-upnp-org:service:RenderingControl:1'
KEYS = {
    'power_off': ('Power off', 'power', 'KEY_POWEROFF'),
    'power_on': ('Power on', 'power', 'KEY_POWERON'),
    'up': ('Up', 'navigation', 'KEY_UP'), 'down': ('Down', 'navigation', 'KEY_DOWN'),
    'left': ('Left', 'navigation', 'KEY_LEFT'), 'right': ('Right', 'navigation', 'KEY_RIGHT'),
    'select': ('Select', 'navigation', 'KEY_ENTER'), 'back': ('Back', 'navigation', 'KEY_RETURN'),
    'home': ('Home', 'navigation', 'KEY_HOME'), 'menu': ('Menu', 'navigation', 'KEY_MENU'),
    'source': ('Input', 'input', 'KEY_SOURCE'),
    'play': ('Play', 'playback', 'KEY_PLAY'), 'pause': ('Pause', 'playback', 'KEY_PAUSE'),
    'stop': ('Stop', 'playback', 'KEY_STOP'),
}
REQUEST = re.compile(r'[A-Za-z0-9\-]{16,80}')


class TvError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def read_json(path):
    try:
        body = json.loads(path.read_text())
        return body if isinstance(body, dict) else {}
    except (OSError, ValueError):
        return {}


def write_json(path, value):
    """Best-effort cache write. On a full disk (partsbox, 2026-11-03) mkstemp's
    new file gets no block and the old code raised ENOSPC out of resolve(), so
    every status call reported "TV helper unavailable" for a TV that was on.
    Fall back to rewriting the existing file in place (it already owns a
    block); if even that fails, carry on without the cache."""
    import tempfile
    body = json.dumps(value)
    name = None
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd, name = tempfile.mkstemp(dir=path.parent, prefix=path.name + '.')
        with os.fdopen(fd, 'w') as out:
            out.write(body)
        os.replace(name, path)
        name = None
    except OSError:
        try:
            with open(path, 'r+') as out:
                out.write(body)
                out.truncate()
        except OSError:
            pass
    finally:
        if name and os.path.exists(name):
            os.unlink(name)


def private_host(host):
    try:
        ip = ipaddress.IPv4Address(host)
        return ip.is_private and not (ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast or ip.is_reserved)
    except (ValueError, TypeError, ipaddress.AddressValueError):
        return False


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise TvError(502, 'TV redirect refused')


def http(host, port, path, data=None, headers=None):
    if not private_host(host) or port not in (8001, 9197) or not path.startswith('/'):
        raise TvError(400, 'Invalid TV endpoint')
    request = urllib.request.Request(f'http://{host}:{port}{path}', data=data, headers=headers or {})
    with urllib.request.build_opener(NoRedirect, urllib.request.ProxyHandler({})).open(request, timeout=2) as response:
        body = response.read(65537)
        if len(body) > 65536:
            raise TvError(502, 'Oversized TV response')
        return body


def discover(udn):
    """Read-only SSDP, exact pinned UDN, bounded to one two-second search."""
    found = []
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.settimeout(0.25)
        sock.sendto(b'M-SEARCH * HTTP/1.1\r\nHOST: 192.0.2.6:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n', ('192.0.2.6', 1900))
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and len(found) < 8:
            try:
                raw, _ = sock.recvfrom(8192)
            except socket.timeout:
                continue
            fields = dict((key.strip().lower(), value.strip()) for line in raw.decode(errors='replace').splitlines() if ':' in line for key, value in [line.split(':', 1)])
            if fields.get('usn', '').split('::')[0].lower() != udn.lower():
                continue
            try:
                location = urllib.parse.urlsplit(fields.get('location', ''))
                if location.scheme == 'http' and location.port == 9197 and location.path == '/dmr' and not location.username and not location.password and private_host(location.hostname):
                    if location.hostname not in found:
                        found.append(location.hostname)
            except ValueError:
                continue
    return found


def unavailable(reason):
    return {'id': 'samsung-tv', 'name': 'TV Samsung', 'model': None, 'available': False,
            'power': 'unknown', 'volume': None, 'muted': None, 'readback': True,
            'observedAt': int(time.time() * 1000), 'backend': None, 'commands': [], 'reason': reason}


class SamsungTv:
    def __init__(self, config=None, cache=CACHE, fetch=http, search=discover, clock=time.time, ws_factory=None):
        self.config = read_json(CONFIG) if config is None else config
        self.cache = cache
        self.fetch, self.search, self.clock, self.ws_factory = fetch, search, clock, ws_factory

    def verify(self, host):
        if not private_host(host):
            return None
        try:
            device = json.loads(self.fetch(host, 8001, '/api/v2/')).get('device', {})
            if device.get('id') != self.config['rest_id']:
                return None
            xml = ET.fromstring(self.fetch(host, 9197, '/dmr'))
            if xml.findtext('.//{*}UDN') != self.config['udn']:
                return None
            service = next((s for s in xml.findall('.//{*}service') if s.findtext('{*}serviceType') == SERVICE), None)
            if service is None or service.findtext('{*}controlURL') != '/upnp/control/RenderingControl1' or service.findtext('{*}SCPDURL') != '/RenderingControl_1.xml':
                return None
            actions = ET.fromstring(self.fetch(host, 9197, '/RenderingControl_1.xml'))
            device['_actions'] = {a.findtext('{*}name') for a in actions.findall('.//{*}action')}
            return device
        except (OSError, ValueError, TypeError, KeyError, ET.ParseError, TvError):
            return None

    def resolve(self):
        if not all(isinstance(self.config.get(key), str) and 10 <= len(self.config[key]) <= 200 for key in ('rest_id', 'udn')):
            raise TvError(503, 'TV identity has not been pinned')
        cache = read_json(self.cache)
        for host in dict.fromkeys([cache.get('host'), self.config.get('host')]):
            device = self.verify(host)
            if device:
                cache.update(host=host, lastSeen=self.clock())
                write_json(self.cache, cache)
                return host, device
        now = self.clock()
        if now - cache.get('discoveredAt', 0) >= 10:
            cache['discoveredAt'] = now
            write_json(self.cache, cache)
            try:
                candidates = self.search(self.config['udn'])
            except OSError:
                candidates = []
            for host in candidates[:8]:
                device = self.verify(host)
                if device:
                    cache.update(host=host, lastSeen=now)
                    write_json(self.cache, cache)
                    return host, device
        raise TvError(503, 'Pinned TV is offline or not discoverable on the home network')

    def soap(self, host, method, value=None):
        body = '<InstanceID>0</InstanceID><Channel>Master</Channel>'
        if method == 'SetVolume':
            body += f'<DesiredVolume>{value}</DesiredVolume>'
        elif method == 'SetMute':
            body += f'<DesiredMute>{int(value)}</DesiredMute>'
        xml = f'<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:{method} xmlns:u="{SERVICE}">{body}</u:{method}></s:Body></s:Envelope>'
        raw = self.fetch(host, 9197, '/upnp/control/RenderingControl1', xml.encode(), {'Content-Type': 'text/xml; charset="utf-8"', 'SOAPAction': f'"{SERVICE}#{method}"'})
        root = ET.fromstring(raw)
        if root.find('.//{*}Fault') is not None or root.find(f'.//{{{SERVICE}}}{method}Response') is None:
            raise TvError(502, 'TV did not confirm the command; no automatic retry')
        return root

    def credentials(self):
        env = {}
        path = Path.home() / '.config/noctalia/samsung-tv.env'
        try:
            for line in path.read_text().splitlines():
                line = line.removeprefix('export ').strip()
                if '=' in line:
                    key, value = line.split('=', 1)
                    env[key] = value.strip().strip('"').strip("'")
        except OSError:
            pass
        return env.get('NOCTALIA_SAMSUNG_TV_REMOTE_NAME', 'Noctalia'), env.get('NOCTALIA_SAMSUNG_TV_REMOTE_TOKEN', '')

    def ws_ready(self):
        return self.config.get('ws_authorized') is True and bool(self.credentials()[1]) and read_json(self.cache).get('wsRejected') is not True

    def status(self):
        try:
            host, device = self.resolve()
        except TvError as error:
            return unavailable(str(error))
        result = unavailable(None)
        result.update(model=str(device.get('modelName', ''))[:100], backend='samsung-lan', power=device.get('PowerState', '').lower() if str(device.get('PowerState', '')).lower() in ('on', 'off') else 'unknown')
        try:
            volume = int(self.soap(host, 'GetVolume').findtext('.//{*}CurrentVolume'))
            if 0 <= volume <= 100 and 'SetVolume' in device['_actions']:
                result['volume'] = volume
                result['commands'].append({'id': 'volume', 'label': 'Volume', 'group': 'volume', 'value': {'type': 'integer', 'min': 0, 'max': 100}})
        except (OSError, ValueError, TypeError, TvError, ET.ParseError):
            pass
        try:
            mute = self.soap(host, 'GetMute').findtext('.//{*}CurrentMute')
            if mute in ('0', '1', 'false', 'true') and 'SetMute' in device['_actions']:
                result['muted'] = mute in ('1', 'true')
                result['commands'].append({'id': 'mute', 'label': 'Mute', 'group': 'volume', 'value': {'type': 'boolean'}})
        except (OSError, ValueError, TypeError, TvError, ET.ParseError):
            pass
        if self.ws_ready():
            result['commands'] += [{'id': key, 'label': label, 'group': group} for key, (label, group, _) in KEYS.items()]
        result['available'] = bool(result['commands'])
        if not self.ws_ready():
            result['reason'] = 'Navigation and power need an authorized Samsung remote connection'
        return result

    def remote_key(self, host, command):
        # Share the existing controller's local mutex. Reject overlapping input;
        # never queue or automatically resend a key.
        import fcntl
        with open('/tmp/tvctl-ws.lock', 'a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise TvError(409, 'TV remote is busy; no command was queued') from error
            try:
                return self._remote_key(host, command)
            finally:
                os.utime('/tmp/tvctl-ws.lock')

    def _remote_key(self, host, command):
        if not self.ws_ready():
            raise TvError(503, 'Samsung remote authorization is unavailable')
        name, token = self.credentials()
        if self.ws_factory is None:
            from websocket import create_connection
            factory = create_connection
        else:
            factory = self.ws_factory
        query = urllib.parse.urlencode({'name': base64.b64encode(name.encode()).decode(), 'token': token})
        ws = None
        try:
            ws = factory(f'wss://{host}:8002/api/v2/channels/samsung.remote.control?{query}', timeout=5, sslopt={'cert_reqs': ssl.CERT_NONE})
            first = json.loads(ws.recv() or '{}')
            if first.get('event') != 'ms.channel.connect':
                cache = read_json(self.cache)
                cache['wsRejected'] = True
                write_json(self.cache, cache)
                raise TvError(503, 'Samsung remote authorization rejected; reconnect explicitly')
            ws.send(json.dumps({'method': 'ms.remote.control', 'params': {'Cmd': 'Click', 'DataOfCmd': KEYS[command][2], 'Option': 'false', 'TypeOfRemote': 'SendRemoteKey'}}))
        finally:
            if ws:
                ws.close()

    def send(self, command, value=None):
        valid_command(command, value)
        host, device = self.resolve()  # revalidate identity immediately before every write
        if command in ('volume', 'mute') and {'volume': 'SetVolume', 'mute': 'SetMute'}[command] not in device['_actions']:
            raise TvError(400, 'TV does not advertise this command')
        if command == 'volume':
            self.soap(host, 'SetVolume', value)
        elif command == 'mute':
            self.soap(host, 'SetMute', value)
        else:
            self.remote_key(host, command)
        return {'ok': True, 'command': command, 'status': 'command-accepted', 'physicalVerified': False}


def valid_command(command, value):
    if command == 'volume' and type(value) is int and 0 <= value <= 100:
        return
    if command == 'mute' and type(value) is bool:
        return
    if command in KEYS and value is None:
        return
    raise TvError(400, 'Unsupported TV command or value')


class TvBridge:
    def __init__(self, runner=subprocess.run, clock=time.time):
        self.runner, self.clock = runner, clock
        self.lock = threading.Lock()
        self.results = OrderedDict()
        self.cache = None

    def run(self, *args):
        try:
            proc = self.runner(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', '-o', 'StrictHostKeyChecking=yes', os.environ.get('TILLER_TV_HOST', 'partsbox-lan'), 'python3', '/home/example/bin/tiller-tv.py', *args], capture_output=True, text=True, timeout=26)
            body = json.loads(proc.stdout)
            if proc.returncode or not isinstance(body, dict):
                raise TvError(502, 'TV command not confirmed; no automatic retry')
            return body
        except (OSError, subprocess.TimeoutExpired, ValueError) as error:
            raise TvError(502, 'TV unavailable or delivery uncertain; no automatic retry') from error

    def snapshot(self):
        if self.cache and self.clock() - self.cache[0] < 5:
            return self.cache[1]
        try:
            body = self.run('status')
        except TvError:
            body = unavailable('TV helper unavailable')
        self.cache = (self.clock(), body)
        return body

    def send(self, request):
        if not isinstance(request, dict) or not {'command', 'request_id'} <= request.keys() or set(request) - {'command', 'value', 'request_id'}:
            raise TvError(400, 'Expected a TV command and unique request_id')
        command, value, request_id = request['command'], request.get('value'), request['request_id']
        if not isinstance(command, str) or not isinstance(request_id, str) or not REQUEST.fullmatch(request_id):
            raise TvError(400, 'Invalid TV command')
        valid_command(command, value)
        if command in KEYS and 'value' in request:
            raise TvError(400, 'Remote keys do not accept a value')
        if not self.lock.acquire(False):
            raise TvError(409, 'A TV command is already in progress; no command was queued')
        try:
            now = self.clock()
            self.results = OrderedDict((key, item) for key, item in self.results.items() if now - item[0] < 300)
            fingerprint = (command, value)
            if request_id in self.results:
                _, previous, result = self.results[request_id]
                if previous != fingerprint:
                    raise TvError(409, 'request_id already belongs to another command')
            else:
                if len(self.results) >= 256:
                    raise TvError(429, 'Too many TV commands')
                try:
                    self.cache = None
                    result = self.run('send', command, json.dumps(value))
                    if result.get('ok') is not True or result.get('command') != command or result.get('status') != 'command-accepted':
                        raise TvError(502, 'TV command not confirmed; no automatic retry')
                    result = {'ok': True, 'command': command, 'request_id': request_id, 'status': 'command-accepted', 'physicalVerified': False}
                    self.cache = None
                except TvError as error:
                    result = error
                self.results[request_id] = (now, fingerprint, result)
            if isinstance(result, TvError):
                raise result
            return result
        finally:
            self.lock.release()


def main(args):
    try:
        tv = SamsungTv()
        if args == ['status']:
            body = tv.status()
        elif len(args) == 3 and args[0] == 'send':
            body = tv.send(args[1], json.loads(args[2]))
        else:
            raise TvError(400, 'Expected status or send <command> <value>')
        print(json.dumps(body))
        return 0
    except Exception:
        print(json.dumps({'error': 'TV operation not confirmed; no automatic retry'}))
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
