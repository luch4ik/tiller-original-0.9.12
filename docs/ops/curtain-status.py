#!/home/example/.venvs/tuya/bin/python
"""Read-only curtain status for bridges older than `homectl status --json`
(which carries this and more). Never moves either motor. Prints {} on failure."""
import json
import runpy

rows = {}
try:
    h = runpy.run_path('/home/example/bin/homectl')
    house = h['House']()
    try:
        curtain = house.curtain2.ep['id']
        reply, reason = house.curtain2.call('status')
        if not reason and isinstance(reply, dict) and reply.get('dps'):
            rows[curtain] = h['named'](reply['dps'], house.reg.dps(curtain, 'curtain2'))
    except Exception:
        pass
    try:
        node = h['home_devices'].KITCHEN_CURTAIN_NODE
        kitchen = house.reg.device_id_for_node(node)
        dps, reason = house.sub_status(kitchen, node)
        if dps:
            rows[kitchen] = {'switch_' + str(k): v for k, v in dps.items() if str(k) in ('1', '2')}
    except Exception:
        pass
    house.gw.close()
    house.curtain2.close()
except Exception:
    pass
print(json.dumps(rows))
