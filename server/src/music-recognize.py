"""Short-lived Shazam lookup. No personal audio is persisted after execution."""
import asyncio
import json
import sys
from shazamio import Shazam

async def main():
    result = await asyncio.wait_for(Shazam().recognize(sys.argv[1]), timeout=30)
    track = result.get('track') or {}
    print(json.dumps({'title':track.get('title'), 'artist':track.get('subtitle')}))

try:
    asyncio.run(main())
except Exception:
    # Provider errors may contain request details; never log those.
    print(json.dumps({'error':'Music recognition unavailable'}))
    sys.exit(1)
