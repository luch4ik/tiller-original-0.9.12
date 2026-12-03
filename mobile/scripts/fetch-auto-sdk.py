#!/usr/bin/env python3
"""Fetch the exact SDK inspected for the private car build; never run it here."""
import hashlib
from pathlib import Path
from urllib.request import urlopen

URL = "https://raw.githubusercontent.com/AndreyPavlenko/Fermata/65a3c16/fermata/lib/auto/aauto.aar"
SHA256 = "99337c3b591ac9670c12b508da38886aedba61dd494f39f5f166f02580ec584b"
target = Path(__file__).resolve().parents[1] / "composeApp/libs/auto/aauto.aar"
with urlopen(URL, timeout=30) as response:
    data = response.read(2_000_000)
if hashlib.sha256(data).hexdigest() != SHA256:
    raise SystemExit("Unexpected auto SDK content; dependency was not installed")
target.parent.mkdir(parents=True, exist_ok=True)
target.write_bytes(data)
print(f"Verified Android Auto SDK: {target}")
