package online.luchik.helm.state

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import online.luchik.helm.net.HelmEvent
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

/**
 * Terminal writes (`turn/terminal-send`) get the same optimistic echo as a normal send. The
 * helm's immediate `terminalInjected` echo (by clientId) and the transcript row an older helm
 * emits later (same text, no clientId, within 30 s) both fold into that one row; hydrations
 * fold it into its transcript twin. A refused RPC marks the row failed and tap-to-retry
 * replaces it — the message is never shown twice and never lost.
 */
class TerminalEchoTest {
    @Test fun terminalSnapshotAdvancesToolOutputAndCompletion() {
        val chat = ChatStore()
        chat.resetTo("terminal-laptop-main", null)
        fun tool(status: String, output: String) = buildJsonObject {
            put("id", "tool"); put("type", "commandExecution")
            put("status", status); put("aggregatedOutput", output)
        }
        chat.hydrate("terminal-laptop-main", thread(tool("inProgress", "partial")))
        chat.hydrate("terminal-laptop-main", thread(tool("completed", "partial\nfinished")))
        assertEquals("completed", chat.byId("tool")!!.status)
        assertEquals("partial\nfinished", chat.byId("tool")!!.output)
    }

    @Test fun terminalTailDoesNotAppendObsoleteRowsAfterNewOutput() {
        val chat = ChatStore()
        chat.resetTo("terminal-main", null)
        chat.hydrate("terminal-main", thread(transcriptRow("old", "old tail", "agentMessage")))
        chat.hydrate("terminal-main", thread(transcriptRow("new", "new tail", "agentMessage")))
        assertEquals(listOf("new"), chat.items.map { it.id })
    }

    private fun completed(threadId: String, item: JsonObject) = HelmEvent(
        seq = 3,
        method = "item/completed",
        params = buildJsonObject { put("threadId", threadId); put("item", item) },
    )

    /** The helm's synthetic echo for a terminal write it just pasted. */
    private fun injectedEcho(clientId: String, text: String) = buildJsonObject {
        put("id", "terminal-$clientId"); put("type", "userMessage"); put("text", text)
        put("clientId", clientId); put("terminalInjected", true); put("status", "completed")
    }

    /** A transcript row as the watch/rollout mapper emits it: content parts, no clientId. */
    private fun transcriptRow(id: String, text: String, type: String = "userMessage") = buildJsonObject {
        put("id", id); put("type", type)
        if (type == "userMessage") put("content", buildJsonArray { add(buildJsonObject { put("type", "text"); put("text", text) }) })
        else put("text", text)
    }

    private fun thread(vararg rows: JsonObject) = buildJsonObject {
        put("readOnly", true)
        put("turns", buildJsonArray {
            add(buildJsonObject { put("id", "t1"); put("status", "completed"); put("items", buildJsonArray { rows.forEach { add(it) } }) })
        })
    }

    private fun ChatStore.userRows() = items.filter { it.type == "userMessage" }

    // ------------------------------------------------------------- store

    @Test fun helmEchoThenTranscriptRowFoldIntoTheOneOptimisticRow() {
        val chat = ChatStore()
        chat.resetTo("claude-a", "/tmp"); chat.readOnly = true
        val local = chat.pushTerminalEcho("c1", "run the tests")
        assertEquals(DeliveryStage.Sending, chat.deliveryStage(local))
        assertTrue(chat.isTerminalEcho(local))

        chat.apply(completed("claude-a", injectedEcho("c1", "run the tests")))
        assertEquals(1, chat.userRows().size, "the helm's echo replaces its optimistic twin")
        assertSame(local, chat.byId("terminal-c1"))
        assertEquals("delivered", local.terminalDelivery)
        assertEquals(DeliveryStage.Done, chat.deliveryStage(local))

        chat.apply(completed("claude-a", transcriptRow("claude-a-h9", "run the tests")))
        assertEquals(1, chat.userRows().size, "the later transcript row is the same message")
        assertSame(local, chat.byId("claude-a-h9"))
        assertEquals("run the tests", local.text)
    }

    @Test fun transcriptRowAloneFoldsByTextOnlyInsideTheWindow() {
        var now = 1_000_000L
        val chat = ChatStore().apply { clock = { now } }
        chat.resetTo("claude-a", "/tmp"); chat.readOnly = true
        val local = chat.pushTerminalEcho("c1", "yes")
        now += 5_000
        chat.apply(completed("claude-a", transcriptRow("claude-a-h1", "yes")))
        assertEquals(1, chat.userRows().size, "an older helm: only the transcript row comes, same text, 5 s later")
        assertSame(local, chat.byId("claude-a-h1"))
        assertEquals(DeliveryStage.Done, chat.deliveryStage(local))

        // A second identical write folds into ITS row, not the first one again.
        val second = chat.pushTerminalEcho("c2", "yes")
        chat.apply(completed("claude-a", transcriptRow("claude-a-h2", "yes")))
        assertEquals(2, chat.userRows().size)
        assertSame(second, chat.byId("claude-a-h2"))

        // Outside the window a same-text row is somebody else's message.
        val third = chat.pushTerminalEcho("c3", "yes")
        now += TERMINAL_ECHO_WINDOW_MS + 1
        chat.apply(completed("claude-a", transcriptRow("claude-a-h3", "yes")))
        assertEquals(4, chat.userRows().size)
        assertNotSame(third, chat.byId("claude-a-h3"))
        // Different text never folds.
        chat.apply(completed("claude-a", transcriptRow("claude-a-h4", "no")))
        assertEquals(5, chat.userRows().size)
    }

    @Test fun hydrationFoldsThePendingEchoIntoItsTwinAndKeepsEarlierRepeats() {
        val chat = ChatStore()
        chat.resetTo("terminal-x", null)
        chat.hydrate("terminal-x", thread(transcriptRow("h1", "yes"), transcriptRow("h2", "ok, done", "agentMessage")))
        assertEquals(2, chat.items.size)

        val local = chat.pushTerminalEcho("c1", "yes")
        assertEquals(3, chat.items.size)
        // The rollout has not caught up yet: the echo stays appended, still pending.
        chat.hydrate("terminal-x", thread(transcriptRow("h1", "yes"), transcriptRow("h2", "ok, done", "agentMessage")))
        assertEquals(listOf("h1", "h2", "local-c1"), chat.items.map { it.id })
        assertEquals("sending", local.terminalDelivery)

        // Now it has: the echo folds into the NEW "yes", the old one stays its own row.
        chat.hydrate("terminal-x", thread(transcriptRow("h1", "yes"), transcriptRow("h2", "ok, done", "agentMessage"), transcriptRow("h3", "yes")))
        assertEquals(listOf("h1", "h2", "h3"), chat.items.map { it.id })
        val twin = assertNotNull(chat.byId("h3"))
        assertEquals("delivered", twin.terminalDelivery)
        assertEquals(DeliveryStage.Done, chat.deliveryStage(twin))
        assertNull(chat.byId("h1")!!.terminalDelivery, "the earlier repeat is untouched")

        // Stable across further hydrations and a late helm echo.
        chat.hydrate("terminal-x", thread(transcriptRow("h1", "yes"), transcriptRow("h2", "ok, done", "agentMessage"), transcriptRow("h3", "yes")))
        assertEquals(listOf("h1", "h2", "h3"), chat.items.map { it.id })
        chat.apply(completed("terminal-x", injectedEcho("c1", "yes")))
        assertEquals(listOf("h1", "h2", "h3"), chat.items.map { it.id }, "a late echo with a spent clientId lands nowhere new")
    }

    @Test fun preparedHydrationMatchesTheSynchronousOne() {
        val payload = buildJsonObject {
            put("name", "laptop"); put("readOnly", true); put("cwd", "/w")
            put("terminal", buildJsonObject { put("available", true); put("kind", "tmux"); put("label", "pane 1") })
            put("queued", buildJsonArray { add(buildJsonObject { put("id", "q1"); put("text", "later"); put("clientId", "cq") }) })
            put("turns", buildJsonArray {
                add(buildJsonObject {
                    put("id", "t1"); put("status", "interrupted")
                    put("items", buildJsonArray { add(transcriptRow("u1", "hi")); add(transcriptRow("a1", "hello", "agentMessage")) })
                })
            })
        }
        val sync = ChatStore().also { it.resetTo("claude-a", null); it.hydrate("claude-a", payload) }
        val split = ChatStore().also { it.resetTo("claude-a", null); it.applyHydration("claude-a", it.prepareHydration("claude-a", payload)) }
        assertEquals(listOf("u1", "a1", "sys-t1"), sync.items.map { it.id })
        assertEquals(sync.items.map { it.id }, split.items.map { it.id })
        assertEquals(sync.items.map { it.turnId to it.turnStatus }, split.items.map { it.turnId to it.turnStatus })
        assertEquals("interrupted", split.byId("sys-t1")!!.status)
        assertEquals("laptop", split.threadName); assertTrue(split.readOnly); assertEquals("/w", split.cwd)
        assertEquals("pane 1", split.terminal?.label); assertEquals("later", split.queued.single().text)
        assertEquals(3, split.tailStart)
    }

    // ---------------- "my message after the response and then my message before it too" (2026-10-24)

    /** The transcript row of a write the helm recognised: the echo's id and clientId. */
    private fun boundRow(id: String, clientId: String, text: String) = buildJsonObject {
        put("id", id); put("type", "userMessage"); put("clientId", clientId); put("terminalInjected", true)
        put("content", buildJsonArray { add(buildJsonObject { put("type", "text"); put("text", text) }) })
    }

    @Test fun echoWordsIgnoreAttachmentLinesImageChipsAndWhitespace() {
        assertEquals("look at this", echoCore("look at this\n\nAttached image \"photo.jpg\": /home/example/.config/tiller/uploads/a.jpg"))
        assertEquals("look at this", echoCore("[Image #3]look at this\n\nAttached image \"photo.jpg\":"), "how Claude Code keeps that paste")
        assertEquals("just look research it", echoCore("Attached image \"b.jpg\":[Image #4]just look\n\nAttached image \"c.jpg\":research it"))
        assertEquals("one two three", echoCore("one  \r\ntwo\t three"))
        assertEquals("", echoCore("Attached image: /x/b.pdf"))
        assertTrue(sameWords("Attached image: /x/b.pdf", "Attached image: /x/b.pdf"), "no words left: identical text")
        assertFalse(sameWords("Attached image: /x/b.pdf", "Attached image: /x/c.pdf"))
        assertTrue(sameWords("Attached image \"shot.jpg\": /up/x.jpg", "Attached image \"shot.jpg\":[Image #1]"), "the path became a chip")
        assertFalse(sameWords("Attached image \"shot.jpg\": /up/x.jpg", "[Image #1]"), "a laptop's own image paste")
    }

    @Test fun backOnABusyTerminalThreadTheHelmNamesTheQueuedPromptByItsEchoSoItShowsOnceBeforeTheReply() {
        var now = 1_000_000L
        val chat = ChatStore().apply { clock = { now } }
        chat.resetTo("claude-a", "/tmp")
        chat.hydrate("claude-a", thread(transcriptRow("u0", "fix the build"), transcriptRow("a0", "Building…", "agentMessage")))
        chat.pushTerminalEcho("c1", "also check the logs")
        chat.apply(completed("claude-a", injectedEcho("c1", "also check the logs")))
        now += 10 * 60_000
        // The phone slept through the turn; the re-read holds the transcript row under the echo's id.
        chat.hydrate("claude-a", thread(
            transcriptRow("u0", "fix the build"), transcriptRow("a0", "Building…", "agentMessage"),
            boundRow("terminal-c1", "c1", "also check the logs"), transcriptRow("a1", "Build fixed; the logs are clean.", "agentMessage"),
        ))
        assertEquals(listOf("u0", "a0", "terminal-c1", "a1"), chat.items.map { it.id })
        assertEquals(DeliveryStage.Done, chat.deliveryStage(chat.byId("terminal-c1")!!))
    }

    @Test fun aStaleTerminalEchoFoldsIntoItsTranscriptTwinByWordsInsteadOfTrailingTheReply() {
        var now = 1_000_000L
        val chat = ChatStore().apply { clock = { now } }
        chat.resetTo("claude-a", "/tmp")
        chat.hydrate("claude-a", thread(transcriptRow("u0", "fix the build"), transcriptRow("a0", "Building…", "agentMessage")))
        chat.pushTerminalEcho("c1", "look at this", images = listOf("/up/a.jpg"))
        chat.apply(completed("claude-a", injectedEcho("c1", "look at this\n\nAttached image \"photo.jpg\": /up/a.jpg")))
        now += 10 * 60_000
        // An older helm (or one that lost track) re-read the row without id or clientId, in Claude Code's words.
        chat.hydrate("claude-a", thread(
            transcriptRow("u0", "fix the build"), transcriptRow("a0", "Building…", "agentMessage"),
            transcriptRow("claude-a-h5", "[Image #1]look at this\n\nAttached image \"photo.jpg\":"),
            transcriptRow("a1", "A menu screenshot.", "agentMessage"),
        ))
        assertEquals(listOf("u0", "a0", "claude-a-h5", "a1"), chat.items.map { it.id }, "no copy after the reply")
        val twin = chat.byId("claude-a-h5")!!
        assertEquals("delivered", twin.terminalDelivery)
        assertSame(twin, chat.byId("terminal-c1"), "a late event under the echo's id lands on the twin")
        chat.apply(completed("claude-a", injectedEcho("c1", "look at this")))
        assertEquals(listOf("u0", "a0", "claude-a-h5", "a1"), chat.items.map { it.id }, "and opens no second row")

        // Still queued in the terminal (no twin yet): the write waits at the end until its row lands.
        val waiting = ChatStore()
        waiting.resetTo("claude-a", "/tmp")
        waiting.hydrate("claude-a", thread(transcriptRow("u0", "fix the build")))
        waiting.pushTerminalEcho("c2", "and add tests")
        waiting.hydrate("claude-a", thread(transcriptRow("u0", "fix the build"), transcriptRow("a0", "Building…", "agentMessage")))
        assertEquals(listOf("u0", "a0", "local-c2"), waiting.items.map { it.id })
    }

    @Test fun repeatedIdenticalTerminalWritesFoldIntoTheirOwnTwinsInOrder() {
        var now = 1_000_000L
        val chat = ChatStore().apply { clock = { now } }
        chat.resetTo("claude-a", "/tmp")
        chat.pushTerminalEcho("c1", "yes")
        now += 60_000
        chat.pushTerminalEcho("c2", "yes")
        now += 60_000
        chat.hydrate("claude-a", thread(
            transcriptRow("h1", "yes"), transcriptRow("a1", "one", "agentMessage"),
            transcriptRow("h2", "yes"), transcriptRow("a2", "two", "agentMessage"),
        ))
        assertEquals(listOf("h1", "a1", "h2", "a2"), chat.items.map { it.id })
        assertEquals("c1", chat.byId("h1")!!.raw?.str("clientId"))
        assertEquals("c2", chat.byId("h2")!!.raw?.str("clientId"))
    }

    @Test fun pastesTheTerminalMergedIntoOnePromptLeaveOneRowLiveAndAfterARead() {
        val chat = ChatStore()
        chat.resetTo("claude-a", "/tmp")
        listOf("m1" to "just look at this", "m2" to "and this", "m3" to "research it").forEach { (clientId, text) ->
            chat.pushTerminalEcho(clientId, text)
            chat.apply(completed("claude-a", injectedEcho(clientId, text)))
        }
        assertEquals(3, chat.userRows().size)
        val prompt = buildJsonObject {
            put("id", "terminal-m1"); put("type", "userMessage"); put("clientId", "m1"); put("terminalInjected", true)
            put("absorbedIds", buildJsonArray { add("terminal-m2"); add("terminal-m3") })
            put("absorbedClientIds", buildJsonArray { add("m2"); add("m3") })
            put("content", buildJsonArray {
                add(buildJsonObject {
                    put("type", "text")
                    put("text", "[Image #2]just look at this\n\nAttached image \"b.jpg\":[Image #3]and this\n\nAttached image \"c.jpg\":research it")
                })
            })
        }
        chat.apply(completed("claude-a", prompt))
        assertEquals(1, chat.userRows().size, "the writes the prompt took in are gone")
        assertNotNull(chat.byId("terminal-m1"))
        assertNull(chat.byId("terminal-m2"))
        chat.hydrate("claude-a", thread(prompt, transcriptRow("a1", "Researching.", "agentMessage")))
        assertEquals(listOf("terminal-m1", "a1"), chat.items.map { it.id })
    }

    @Test fun aTerminalWriteFromAnotherDeviceFoldsIntoItsTwinOnARead() {
        val chat = ChatStore()
        chat.resetTo("claude-a", "/tmp")
        chat.hydrate("claude-a", thread(transcriptRow("u0", "fix the build")))
        // The web client sent it: this phone only saw the helm's echo.
        chat.apply(completed("claude-a", injectedEcho("w1", "ship it")))
        chat.hydrate("claude-a", thread(
            transcriptRow("u0", "fix the build"), transcriptRow("claude-a-h3", "ship it"), transcriptRow("a1", "Shipped.", "agentMessage"),
        ))
        assertEquals(listOf("u0", "claude-a-h3", "a1"), chat.items.map { it.id })
    }

    @Test fun aLiveCodexTerminalPollNeverAppendsAWriteWithAttachmentsItsSnapshotHolds() {
        val chat = ChatStore()
        chat.resetTo("terminal-laptop-main", null)
        chat.hydrate("terminal-laptop-main", thread(transcriptRow("rollout-10", "earlier"), transcriptRow("rollout-11", "ok", "agentMessage")))
        chat.pushTerminalEcho("k1", "continue", images = listOf("/up/p.jpg"))
        chat.apply(completed("terminal-laptop-main", injectedEcho("k1", "continue\n\nAttached image \"p.jpg\": /up/p.jpg")))
        // Codex records the paste verbatim — attachment line included — under its rollout id.
        val snapshot = thread(
            transcriptRow("rollout-10", "earlier"), transcriptRow("rollout-11", "ok", "agentMessage"),
            transcriptRow("rollout-90", "continue\n\nAttached image \"p.jpg\": /up/p.jpg"), transcriptRow("rollout-91", "Continuing.", "agentMessage"),
        )
        chat.hydrate("terminal-laptop-main", snapshot)
        chat.hydrate("terminal-laptop-main", snapshot)
        assertEquals(listOf("rollout-10", "rollout-11", "rollout-90", "rollout-91"), chat.items.map { it.id })
    }

    @Test fun aResyncAppliesTheRunVerdictBeforeMergingSoAFinishedHermesTurnLeavesNoTrailingCopy() {
        val chat = ChatStore()
        chat.resetTo("hermes-a", null)
        chat.pushLocal(ItemState("local-c1", "userMessage", buildJsonObject {
            put("clientId", "c1")
            put("content", buildJsonArray { add(buildJsonObject { put("type", "text"); put("text", "question") }) })
        }))
        chat.apply(HelmEvent(seq = 1, method = "turn/started", params = buildJsonObject {
            put("threadId", "hermes-a"); put("turn", buildJsonObject { put("id", "turn-1") })
        }))
        // The phone slept through the reply and its turn/completed; the stream comes back with a resync.
        val snapshot = buildJsonObject {
            put("running", false)
            put("turns", buildJsonArray {
                add(buildJsonObject {
                    put("id", "hist-1"); put("status", "completed")
                    put("items", buildJsonArray { add(transcriptRow("hist-user-1", "question")); add(transcriptRow("hist-msg-2", "answer", "agentMessage")) })
                })
            })
        }
        // What HelmSession does on that resync: the snapshot's run verdict first, then the merge.
        chat.reconcileRun(snapshot)
        chat.hydrate("hermes-a", snapshot)
        assertEquals(listOf("hist-user-1", "hist-msg-2"), chat.items.map { it.id })
    }

    // ----------------------------------------------------------- session

    private fun readOnlySession(helm: LoopbackHelm, scope: CoroutineScope): HelmSession {
        val session = HelmSession(helm.client, scope)
        session.chat.resetTo("claude-a", "/tmp")
        session.chat.readOnly = true
        session.chat.terminal = TerminalInfo(available = true, kind = "tmux", label = "pane 1")
        return session
    }

    private suspend fun ChatStore.awaitStage(row: ItemState, stage: DeliveryStage) =
        withTimeout(5_000) { while (deliveryStage(row) != stage) delay(10) }

    @Test fun sendToTerminalNowEchoesBeforeTheNetworkAndPassesTheClientId() = runBlocking<Unit> {
        LoopbackHelm { _, _, _ -> 200 to """{"result":{"terminal":{"ok":true}}}""" }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val session = readOnlySession(helm, scope)
                val chat = session.chat
                var sent = false
                session.sendToTerminalNow("hello there") { sent = true }
                // No suspension yet: the row is already on screen.
                val row = chat.items.single()
                assertEquals("hello there", row.text)
                assertEquals(DeliveryStage.Sending, chat.deliveryStage(row))
                withTimeout(5_000) { while (!sent) delay(10) }
                assertEquals(DeliveryStage.Sent, chat.deliveryStage(row))
                val call = helm.calls("turn/terminal-send").single()
                val clientId = row.raw!!.str("clientId")!!
                assertEquals("claude-a", call.params["threadId"]?.jsonPrimitive?.content)
                assertEquals(clientId, call.params["clientId"]?.jsonPrimitive?.content)
                assertEquals("hello there", (call.params["input"] as JsonArray).single().jsonObject["text"]?.jsonPrimitive?.content)
                // The helm's echo lands: the same row, now delivered.
                session.apply(completed("claude-a", injectedEcho(clientId, "hello there")))
                assertEquals(1, chat.items.size)
                assertSame(row, chat.byId("terminal-$clientId"))
                assertEquals(DeliveryStage.Done, chat.deliveryStage(row))
            } finally {
                scope.cancel()
            }
        }
    }

    @Test fun aRefusedTerminalSendMarksTheRowFailedAndRetryReplacesIt() = runBlocking<Unit> {
        var fail = true
        LoopbackHelm { _, method, _ ->
            if (method == "turn/terminal-send" && fail) 500 to """{"error":"That live Claude terminal has closed or changed owner."}"""
            else 200 to """{"result":{}}"""
        }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val session = readOnlySession(helm, scope)
                val chat = session.chat
                session.sendToTerminalNow("deploy it")
                val first = chat.items.single()
                chat.awaitStage(first, DeliveryStage.Failed)
                assertEquals("failed", first.terminalDelivery)
                assertEquals("deploy it", first.text, "the text is kept for the retry")
                assertTrue(chat.notice?.message?.contains("closed or changed owner") == true, "${chat.notice}")
                assertSame(first, chat.failedUserItem(null))

                // Tap to retry: one bubble, a fresh clientId, the old one gone.
                fail = false
                session.resend(first)
                val second = chat.items.single()
                assertNotSame(first, second)
                assertEquals("deploy it", second.text)
                assertNull(chat.byId(first.id))
                chat.awaitStage(second, DeliveryStage.Sent)
                val ids = helm.calls("turn/terminal-send").map { it.params["clientId"]?.jsonPrimitive?.content }
                assertEquals(2, ids.size)
                assertNotEquals(ids[0], ids[1])
                assertEquals(second.raw!!.str("clientId"), ids[1])
                assertEquals(1, chat.items.size)
            } finally {
                scope.cancel()
            }
        }
    }

    @Test fun sendOnAWatchedThreadWithATerminalGoesThroughTheEcho() = runBlocking<Unit> {
        LoopbackHelm { _, _, _ -> 200 to """{"result":{}}""" }.use { helm ->
            val scope = CoroutineScope(coroutineContext + SupervisorJob())
            try {
                val session = readOnlySession(helm, scope)
                var accepted = false
                session.send("status?", onAccepted = { accepted = true })
                val row = session.chat.items.single()
                assertEquals("status?", row.text)
                assertTrue(session.chat.isTerminalEcho(row))
                withTimeout(5_000) { while (!accepted) delay(10) }
                assertEquals(listOf("turn/terminal-send"), helm.methods())
                assertEquals(1, session.chat.items.size)
            } finally {
                scope.cancel()
            }
        }
    }
}
