    async def _handle_deliveries(self, request):
        auth_err = self._check_auth(request)
        if auth_err is not None:
            return auth_err
        try:
            after = int(request.query.get('after', '0'))
            if after < 0 or after > 9223372036854775807:
                raise ValueError()
        except (TypeError, ValueError):
            return web.json_response(_openai_error('Invalid delivery cursor'), status=400)
        db = await self._ensure_session_db_async()
        if db is None:
            return web.json_response(_openai_error('Session database unavailable'), status=503)
        def read():
            import sqlite3
            from pathlib import Path
            connection = sqlite3.connect(Path(db.db_path).resolve().as_uri()+'?mode=ro', uri=True, timeout=5)
            connection.row_factory = sqlite3.Row
            try:
                rows = connection.execute("SELECT m.id, m.session_id, m.content FROM messages m JOIN sessions s ON s.id=m.session_id WHERE m.id>? AND m.finish_reason='tiller_delivery' AND s.source IN ('api_server','tiller') ORDER BY m.id LIMIT 50", (after,)).fetchall()
                return [dict(row) for row in rows]
            finally:
                connection.close()
        return web.json_response({'data': await asyncio.to_thread(read)})

