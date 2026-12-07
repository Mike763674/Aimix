"""In-memory coordination-pipe fixtures; no target processes or model calls."""
import copy
import importlib.util
import json
import struct
import sys
import unittest

spec = importlib.util.spec_from_file_location("questions", sys.argv.pop(1))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
THREAD = "22222222-2222-4222-8222-222222222222"
TURN = "33333333-3333-4333-8333-333333333333"
CLIENT = "55555555-5555-4555-8555-555555555555"
OWNER = "66666666-6666-4666-8666-666666666666"
MESSAGE = "77777777-7777-4777-8777-777777777777"
NEXT_TURN = "88888888-8888-4888-8888-888888888888"
SOURCE = "call_original_async"
BINDING = dict(pid=4242, executable=r"C:\Programs\Codex\Codex.exe", createdAt="134374099725817461",
               appToolsPipePath=r"\\.\pipe\codex-app-tools-44444444-4444-4444-8444-444444444444")
ITEM = dict(type="agentMessage", id=SOURCE, questions=[dict(title="选择方向？", options=["继续", "调整"]),
                                                        dict(title="再说明一句", options=[])])
QUESTIONS = m.async_source(dict(turnId=TURN), ITEM)["allQuestions"]
ANSWERS = {QUESTIONS[0]["id"]: ["继续"], QUESTIONS[1]["id"]: ["按原账号继续"]}


def request(operation="answer-async"):
    if operation == "questions": return dict(operation=operation, binding=BINDING, threadId=THREAD)
    return dict(operation=operation, binding=BINDING, threadId=THREAD, expectedTurnId=TURN, expectedSourceItemId=SOURCE,
                expectedQuestions=QUESTIONS, answers=ANSWERS, clientMessageId=MESSAGE)


def reply_text(value):
    return m.ASYNC_PREFIX + "\n" + json.dumps(m.expected_reply(value), ensure_ascii=False, separators=(",", ":")) + "\n" + m.ASYNC_SUFFIX


def hash_status():
    body = request("answer-async-status")
    body.pop("expectedQuestions"); body.pop("answers")
    body["expectedAnswerHash"] = m.canonical_answers_hash(ANSWERS)
    return body


class Fake:
    def __init__(self, mode="active"):
        self.mode = mode
        self.incoming = bytearray()
        self.next = 0
        self.closed = []
        self.writes = []
        self.following = []
        self.sent = None
        self.accepted = False
        self.partial = False
        self.tool_output = False
        self.canonical = False

    def open_process(self, pid): self.next += 1; return self.next
    def identity(self, handle): return dict(exe=BINDING["executable"], createdAt=BINDING["createdAt"])
    def open_pipe(self, name): self.next += 1; return self.next
    def pipe_server_pid(self, handle): return BINDING["pid"]
    def close(self, handle): self.closed.append(handle)

    def frame(self, value):
        body = json.dumps(value).encode()
        self.incoming += struct.pack("<I", len(body)) + body

    def state(self):
        turn = dict(turnId=TURN, status="completed" if self.mode == "idle" else "inProgress", items=[copy.deepcopy(ITEM)])
        turns = [turn]
        if self.partial or self.tool_output:
            value = request()
            value["expectedQuestions"] = QUESTIONS[:1]
            text = reply_text(value)
            turn["items"].append(dict(type="functionCallOutput", output=text) if self.tool_output else
                                 dict(type="userMessage", id="prior-reply", content=[dict(type="text", text=text)]))
        if self.sent is not None and self.mode != "stale":
            if self.mode == "idle":
                turns.append(dict(turnId=NEXT_TURN, status="inProgress", items=[dict(type="userMessage", id="original-user-reply",
                    clientId=MESSAGE, content=self.sent)]))
            else:
                turn["items"].append(dict(type="steeringUserMessage", id="original-steer", clientUserMessageId=MESSAGE,
                    status="accepted" if self.accepted else "pending", targetTurnId=TURN, input=self.sent))
        result = dict(id=THREAD, cwd=r"C:\OriginalProject", requests=[], turns=turns,
                      threadRuntimeStatus=dict(type="idle" if self.mode == "idle" and self.sent is None else "active"))
        if self.mode == "blocking":
            result["requests"] = [dict(id=13, method="item/commandExecution/requestApproval", params={})]
        if self.mode == "later-turn":
            turns.append(dict(turnId=NEXT_TURN, status="inProgress", items=[dict(type="userMessage", id="new-task", content=[dict(type="text", text="unrelated task")])]))
        if self.canonical:
            result["turns"] = []
            result["turnHistory"] = dict(kind="canonical", history=dict(
                entitiesByKey={"turn:" + t["turnId"]: t for t in turns},
                islands=[dict(entries=[dict(key="turn:" + t["turnId"], value="turn:" + t["turnId"]) for t in turns])]))
        return result

    def transfer(self, handle, data, deadline, writing=False):
        if not writing:
            if not self.incoming: raise m.base.PipeError("PIPE_TIMEOUT", "PRIVATE_CANARY")
            count = min(data, 17, len(self.incoming))
            result = bytes(self.incoming[:count]); del self.incoming[:count]
            return result
        message = json.loads(bytes(data)[4:].decode())
        method, params = message.get("method"), message.get("params", {})
        if method == "thread-stream-following-changed":
            self.following.append(params["following"])
            if params["following"]:
                self.frame(dict(type="broadcast", method="thread-stream-state-changed", version=11,
                    sourceClientId=CLIENT if self.mode == "spoof" else OWNER, params=dict(conversationId=THREAD, hostId="local",
                    change=dict(type="snapshot", revision=2 if self.sent else 1, conversationState=self.state()))))
            return len(data)
        if method == "initialize": result, owner = dict(clientId=CLIENT), CLIENT
        elif method == "thread-owner-discovery": result, owner = {}, OWNER
        elif method in ("thread-follower-steer-turn", "thread-follower-start-turn"):
            self.writes.append(message)
            assert message["targetClientId"] == OWNER
            if method == "thread-follower-steer-turn":
                assert message["version"] == 1 and self.mode != "idle"
                inputs, restore = params["input"], params["restoreMessage"]
                assert params["clientUserMessageId"] == MESSAGE and "toolOutput" not in params
                result = dict(result=dict(turnId=NEXT_TURN if self.mode == "retarget" else TURN))
            else:
                assert message["version"] == 2 and self.mode == "idle"
                start = params["turnStart"]
                inputs, restore = start["request"]["input"], start["context"]["restoreMessage"]
                assert start["request"]["clientUserMessageId"] == MESSAGE and "toolOutput" not in start["request"]
                assert start["request"]["turnTrigger"] == "send_user_message_async_question"
                assert start["context"]["inheritThreadSettings"] is True
                assert "useAppServerPermissionDefault" not in start["context"]
                assert not set(start["request"]) & {"model", "effort", "approvalPolicy", "sandboxPolicy"}
                result = dict(result=dict(turn=dict(id=NEXT_TURN)))
            assert params["conversationId"] == THREAD
            assert restore["id"] == MESSAGE and restore["context"]["turnTrigger"] == "send_user_message_async_question"
            assert len(inputs) == 1 and inputs[0]["type"] == "text" and inputs[0]["text"] == reply_text(request())
            self.sent = inputs
            self.accepted = self.mode != "queued"
            owner = CLIENT if self.mode == "owner-change" else OWNER
            if self.mode == "disconnect": return len(data)
        else: raise AssertionError(method)
        self.frame(dict(type="response", requestId=message["requestId"], resultType="success", method=method,
                        handledByClientId=owner, result=result))
        return len(data)


class Cases(unittest.TestCase):
    def test_query_preserves_full_identity_and_original_partial_indices(self):
        fake = Fake(); fake.partial = True; fake.canonical = True
        result = m.run_request(request("questions"), fake)
        self.assertTrue(result["ok"])
        card = result["asyncRequests"][0]
        self.assertEqual(card["allQuestions"], QUESTIONS)
        self.assertEqual(card["questions"], QUESTIONS[1:])
        self.assertEqual(fake.writes, [])
        self.assertEqual(fake.closed, [3, 2, 1])

    def test_tool_output_never_submits_native_question_card(self):
        fake = Fake(); fake.tool_output = True
        result = m.run_request(request("questions"), fake)
        self.assertEqual(result["asyncRequests"][0]["questions"], QUESTIONS)
        self.assertEqual(fake.writes, [])

    def test_active_answer_is_one_plain_steer_and_confirmed_receipt(self):
        fake = Fake(); fake.canonical = True
        result = m.run_request(request(), fake)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["code"], "CODEX_QUESTION_ANSWERED")
        self.assertEqual(result["clientMessageId"], MESSAGE)
        self.assertEqual(result["deliveryTurnId"], TURN)
        self.assertEqual(len(fake.writes), 1)
        self.assertEqual(fake.closed, [3, 2, 1])
        self.assertIs(fake.following[-1], False)

    def test_idle_answer_starts_same_thread_without_settings_overrides(self):
        fake = Fake("idle")
        result = m.run_request(request(), fake)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["code"], "CODEX_QUESTION_ANSWERED")
        self.assertEqual(result["deliveryTurnId"], NEXT_TURN)
        self.assertEqual([entry["method"] for entry in fake.writes], ["thread-follower-start-turn"])

    def test_pending_steer_returns_queued_and_read_only_status_confirms_later(self):
        fake = Fake("queued")
        result = m.run_request(request(), fake)
        self.assertEqual(result["code"], "CODEX_QUESTION_ANSWER_QUEUED")
        self.assertEqual(len(fake.writes), 1)
        self.assertEqual(len(m.async_requests(fake.state())), 1)
        fake.accepted = True
        result = m.run_request(request("answer-async-status"), fake)
        self.assertEqual(result["code"], "CODEX_QUESTION_ANSWERED")
        self.assertEqual(len(fake.writes), 1)

    def test_stale_post_send_snapshots_return_queued_without_resending(self):
        fake = Fake("stale")
        result = m.run_request(request(), fake)
        self.assertEqual(result["code"], "CODEX_QUESTION_ANSWER_QUEUED")
        self.assertEqual(result["clientMessageId"], MESSAGE)
        self.assertEqual(len(fake.writes), 1)

    def test_hash_status_confirms_accepted_steer_and_user_without_any_send(self):
        for mode in ("active", "idle"):
            fake = Fake(mode)
            fake.sent = [dict(type="text", text=reply_text(request()), text_elements=[])]
            fake.accepted = True
            result = m.run_request(hash_status(), fake)
            self.assertEqual(result["code"], "CODEX_QUESTION_ANSWERED")
            self.assertEqual(result["deliveryTurnId"], NEXT_TURN if mode == "idle" else TURN)
            self.assertEqual(fake.writes, [])
            self.assertNotIn("按原账号", json.dumps(result, ensure_ascii=False))

    def test_hash_status_wrong_hash_client_source_turn_and_pending_remain_queued(self):
        for field, value in [("expectedAnswerHash", "0" * 64), ("clientMessageId", CLIENT),
                             ("expectedSourceItemId", "different-call"), ("expectedTurnId", NEXT_TURN)]:
            fake = Fake()
            fake.sent = [dict(type="text", text=reply_text(request()), text_elements=[])]
            fake.accepted = True
            body = hash_status(); body[field] = value
            result = m.run_request(body, fake)
            self.assertEqual(result["code"], "CODEX_QUESTION_ANSWER_QUEUED", (field, result))
            self.assertIsNone(result["deliveryTurnId"])
            self.assertEqual(fake.writes, [])
        fake = Fake("queued"); fake.sent = [dict(type="text", text=reply_text(request()), text_elements=[])]
        self.assertEqual(m.run_request(hash_status(), fake)["code"], "CODEX_QUESTION_ANSWER_QUEUED")
        self.assertEqual(fake.writes, [])

    def test_hash_status_refuses_mixed_payload_and_cannot_be_used_for_writes(self):
        for update in [dict(answers=ANSWERS), dict(expectedQuestions=QUESTIONS), dict(operation="answer-async"),
                       dict(expectedAnswerHash="not-a-hash")]:
            fake = Fake(); body = hash_status(); body.update(update)
            result = m.run_request(body, fake)
            self.assertFalse(result["ok"]); self.assertFalse(result["uncertain"])
            self.assertEqual(fake.writes, [])
            self.assertEqual(fake.next, 0)

    def test_changed_identity_partial_answers_and_blocking_requests_refuse_writes(self):
        for field, value in [("expectedTurnId", NEXT_TURN), ("expectedSourceItemId", "different-source"), ("clientMessageId", "bad")]:
            fake = Fake(); body = copy.deepcopy(request()); body[field] = value
            result = m.run_request(body, fake)
            self.assertFalse(result["ok"]); self.assertFalse(result["uncertain"]); self.assertEqual(fake.writes, [])
        for mode in ("blocking", "spoof", "later-turn"):
            fake = Fake(mode); result = m.run_request(request(), fake)
            self.assertFalse(result["ok"]); self.assertFalse(result["uncertain"]); self.assertEqual(fake.writes, [])
        fake = Fake(); fake.partial = True
        result = m.run_request(request(), fake)
        self.assertEqual(result["code"], "QUESTION_CHANGED"); self.assertEqual(fake.writes, [])

    def test_uncertain_send_is_never_retried_or_fallen_back_to_start(self):
        for mode in ("disconnect", "owner-change", "retarget"):
            fake = Fake(mode); result = m.run_request(request(), fake)
            self.assertFalse(result["ok"]); self.assertTrue(result["uncertain"])
            self.assertEqual(len(fake.writes), 1)
            self.assertEqual(fake.writes[0]["method"], "thread-follower-steer-turn")
            self.assertNotIn("PRIVATE_CANARY", json.dumps(result))


unittest.main()
