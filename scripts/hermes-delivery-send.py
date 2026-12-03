        # Durable delivery, not an HTTP push: the transcript and replay API
        # expose the saved result even when no Tiller client is connected.
        if not isinstance(chat_id, str) or not re.fullmatch(r'[A-Za-z0-9_.-]{1,128}', chat_id) or '..' in chat_id:
            return SendResult(success=False, error='Invalid API conversation ID')
        if not isinstance(content, str) or not content.strip() or len(content) > 200000:
            return SendResult(success=False, error='Invalid API delivery content')
        db = await self._ensure_session_db_async()
        if db is None:
            return SendResult(success=False, error='Session database unavailable')
        def persist():
            session = db.get_session(chat_id)
            if not session or session.get('source') not in {'api_server', 'tiller'}:
                return None
            return db.append_message(chat_id, 'assistant', content='[Scheduled update]\n'+content, finish_reason='tiller_delivery')
        try:
            message_id = await asyncio.to_thread(persist)
        except Exception:
            logger.exception('API delivery persistence failed')
            return SendResult(success=False, error='API delivery could not be saved')
        if message_id is None:
            return SendResult(success=False, error='API conversation not found')
        return SendResult(success=True, message_id=str(message_id))

