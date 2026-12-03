"""Run on the Hermes host: five bounded, exact-model streaming probes."""
import json
import os
import time
from urllib.parse import urlsplit

os.environ['HERMES_HOME'] = '/root/.hermes'
from dotenv import load_dotenv
load_dotenv('/root/.hermes/.env')
from hermes_cli.runtime_provider import resolve_runtime_provider
import yaml
from agent.anthropic_adapter import build_anthropic_client, build_anthropic_kwargs
from hermes_constants import resolve_reasoning_config

runtime = resolve_runtime_provider()  # no fallback resolver
config = yaml.safe_load(open('/root/.hermes/config.yaml'))
model = config['model']['default']
assert model == 'deepseek-v4.1-flash-expires-on-0910', 'Configured model changed; stop'
print(json.dumps({'route': 'direct', 'model': model, 'provider': runtime.get('provider'),
                  'host': urlsplit(runtime['base_url']).hostname,
                  'mode': runtime.get('api_mode')}), flush=True)
assert runtime.get('api_mode') == 'anthropic_messages', 'Wire mode changed; stop'
client = build_anthropic_client(runtime['api_key'], runtime['base_url'], timeout=60).with_options(max_retries=0)
reasoning = resolve_reasoning_config(config, model)
kwargs = build_anthropic_kwargs(model=model, tools=None, max_tokens=128,
    reasoning_config=reasoning, base_url=runtime['base_url'],
    messages=[{'role': 'user', 'content': 'Tiller latency QA. Do not use tools or save memory. Reply with exactly: TILLER_LATENCY_OK'}])
print(json.dumps({'reasoning': reasoning, 'thinking': kwargs.get('thinking')}), flush=True)
for index in range(1, 6):
    start = time.monotonic()
    first_event = first_text = None
    text = ''
    models = set()
    try:
        with client.messages.stream(**kwargs) as stream:
            for chunk in stream:
                now = round((time.monotonic() - start) * 1000)
                if first_event is None:
                    first_event = now
                if chunk.type == 'message_start':
                    models.add(chunk.message.model)
                if chunk.type == 'content_block_delta':
                    if chunk.delta.type == 'text_delta' and chunk.delta.text:
                        if first_text is None:
                            first_text = now
                        text += chunk.delta.text
        print(json.dumps({'route': 'direct', 'sample': index, 'firstEventMs': first_event,
                          'firstTextMs': first_text, 'totalMs': round((time.monotonic()-start)*1000),
                          'models': sorted(models), 'exactReply': text.strip() == 'TILLER_LATENCY_OK'}), flush=True)
    except Exception as error:
        print(json.dumps({'route': 'direct', 'sample': index, 'errorType': type(error).__name__,
                          'status': getattr(error, 'status_code', None)}), flush=True)
        raise SystemExit(1)  # never change models or print credential-bearing exceptions
