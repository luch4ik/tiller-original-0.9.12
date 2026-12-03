import type {Request, Response} from 'express';

/** Safari probes bytes=0-1; suffix/open-ended ranges support seeking. */
export function sendMediaBytes(req: Request, res: Response, bytes: Buffer): void {
  res.setHeader('Accept-Ranges', 'bytes');
  const header = req.headers.range;
  if (!header || req.headers['if-range']) { res.send(bytes); return; }
  const match = /^bytes=([0-9]*)-([0-9]*)$/.exec(header);
  let start = 0, end = bytes.length - 1;
  if (match && (match[1] || match[2])) {
    if (match[1]) { start = Number(match[1]); if (match[2]) end = Number(match[2]); }
    else { const suffix = Number(match[2]); start = Math.max(0, bytes.length - suffix); }
  }
  if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= bytes.length || end < start) {
    res.status(416).setHeader('Content-Range', 'bytes */' + bytes.length); res.end(); return;
  }
  end = Math.min(end, bytes.length - 1);
  res.status(206).setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + bytes.length);
  res.send(bytes.subarray(start, end + 1));
}
