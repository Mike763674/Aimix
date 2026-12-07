"""Read or answer only current, exact Codex user-input requests; never approve tools."""
import importlib.util
import hashlib
import json
import os
from pathlib import Path
import struct
import sys
import time
import uuid

spec = importlib.util.spec_from_file_location("aimix_codex_pipe", Path(__file__).with_name("codex_pipe_bridge.py"))
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
MAX_FRAME = 64 * 1024 * 1024
MAX_OUTPUT = 262144
ASYNC_PREFIX = "<send_user_message_question_reply>"
ASYNC_SUFFIX = "</send_user_message_question_reply>"


def plain_text(value, maximum=4000):
    return isinstance(value, str) and 0 < len(value) <= maximum and all(ord(c) >= 32 or c in "\n\r\t" for c in value)


def clean_request(value, thread):
    if not isinstance(value, dict) or value.get("method") != "item/tool/requestUserInput":
        return None
    params = value.get("params")
    if not isinstance(params, dict) or params.get("threadId") != thread or not base.valid_uuid(params.get("turnId")):
        return None
    rid = value.get("id")
    if not ((type(rid) is int and 0 <= rid <= 2**53 - 1) or plain_text(rid, 200)):
        return None
    questions = params.get("questions")
    if not isinstance(questions, list) or not 1 <= len(questions) <= 8:
        return None
    result = []
    for q in questions:
        if not isinstance(q, dict) or not plain_text(q.get("id"), 256) or not plain_text(q.get("question"), 2000):
            return None
        options = q.get("options") or []
        if not isinstance(options, list) or len(options) > 16:
            return None
        cleaned = []
        for option in options:
            if not isinstance(option, dict) or not plain_text(option.get("label"), 300):
                return None
            description = option.get("description") or ""
            if not isinstance(description, str) or len(description) > 1000:
                return None
            cleaned.append({"label": option["label"], "description": description})
        result.append({"id": q["id"], "header": str(q.get("header") or "问题")[:80], "question": q["question"],
                       "options": cleaned, "multiSelect": False, "allowCustom": True, "isSecret": q.get("isSecret") is True})
    if len({q["id"] for q in result}) != len(result):
        return None
    return {"nativeRequestId": rid, "turnId": params["turnId"], "questions": result}


def state_turns(state):
    """Materialized turns in the same order as the original desktop history."""
    turns = []
    history = (state.get("turnHistory") or {}).get("history") or {}
    entities = history.get("entitiesByKey") or {}
    if isinstance(entities, dict):
        islands = history.get("islands")
        if isinstance(islands, list):
            for island in islands:
                for entry in island.get("entries") or []:
                    value = entities.get(entry.get("value")) if isinstance(entry, dict) else None
                    if isinstance(value, dict): turns.append(value)
        else:
            turns.extend(value for value in entities.values() if isinstance(value, dict))
    turns.extend(t for t in state.get("turns") or [] if isinstance(t, dict))
    unique = {}
    for turn in turns:
        key = turn.get("turnId") or turn.get("id")
        if key is not None: unique[key] = turn
    return list(unique.values())


def async_question_id(source, index):
    return json.dumps(["request_user_input_async", source, index], ensure_ascii=False, separators=(",", ":"))


def async_source(turn, item):
    if item.get("type") != "agentMessage" or not plain_text(item.get("id"), 200) or not base.valid_uuid(turn.get("turnId")):
        return None
    raw = item.get("questions")
    if not isinstance(raw, list) or not 1 <= len(raw) <= 8: return None
    questions = []
    for index, q in enumerate(raw):
        if not isinstance(q, dict) or not plain_text(q.get("title"), 2000): return None
        options = q.get("options") or []
        if not isinstance(options, list) or len(options) > 16 or any(not plain_text(option, 300) for option in options): return None
        questions.append({"id": async_question_id(item["id"], index), "header": "问题 " + str(index + 1), "question": q["title"],
                          "options": [{"label": option, "description": ""} for option in options],
                          "multiSelect": False, "allowCustom": True, "isSecret": False})
    return {"sourceItemId": item["id"], "turnId": turn["turnId"], "allQuestions": questions}


def reply_entries(item):
    # This is the desktop's own distinction: a tool result/delegation can reach
    # the model, but does not submit the human's async question card.
    if item.get("type") == "userMessage":
        contents = item.get("content")
    elif item.get("type") == "steeringUserMessage" and item.get("status") == "accepted":
        contents = item.get("input")
    else:
        return []
    if not isinstance(contents, list): return []
    text = "\n".join(p.get("text", "") for p in contents if isinstance(p, dict) and p.get("type") == "text" and isinstance(p.get("text"), str)).strip()
    if not text.startswith(ASYNC_PREFIX) or not text.endswith(ASYNC_SUFFIX) or len(text) > 60000: return []
    try: result = json.loads(text[len(ASYNC_PREFIX):-len(ASYNC_SUFFIX)])
    except (ValueError, TypeError): return []
    if isinstance(result, dict): result = [result]
    if not isinstance(result, list) or not 1 <= len(result) <= 8: return []
    if any(not isinstance(r, dict) or not plain_text(r.get("questionItemId"), 256) or not isinstance(r.get("question"), str) or not isinstance(r.get("answer"), str) for r in result): return []
    return result


def async_requests(state):
    turns = state_turns(state)
    if not turns: return []
    latest = turns[-1]
    answered = {entry["questionItemId"] for turn in turns for item in turn.get("items") or [] if isinstance(item, dict) for entry in reply_entries(item)}
    result = []
    for item in latest.get("items") or []:
        source = async_source(latest, item) if isinstance(item, dict) else None
        if source:
            pending = [q for q in source["allQuestions"] if q["id"] not in answered]
            if pending: result.append({**source, "questions": pending})
    return result


def expected_reply(request):
    return [{"questionItemId": q["id"], "question": q["question"], "answer": request["answers"][q["id"]][0]} for q in request["expectedQuestions"]]


def async_receipt(state, request):
    expected = expected_reply(request)
    wanted = {q["id"] for q in request["expectedQuestions"]}
    for turn in state_turns(state):
        for item in turn.get("items") or []:
            if not isinstance(item, dict): continue
            entries = reply_entries(item)
            if entries != expected: continue
            client_id = item.get("clientUserMessageId") if item.get("type") == "steeringUserMessage" else item.get("clientId")
            if client_id is not None and client_id != request["clientMessageId"]: continue
            delivery_turn = item.get("targetTurnId") if item.get("type") == "steeringUserMessage" else turn.get("turnId")
            if not base.valid_uuid(delivery_turn): continue
            # Acknowledgement and disappearance of these exact questions are
            # both required; a successful RPC result alone is insufficient.
            if any(wanted & {q["id"] for q in card["questions"]} for card in async_requests(state)): continue
            return delivery_turn
    return None


def canonical_answers_hash(answers):
    """Match JS canonicalAnswersHash without persisting answer text."""
    ordered = {key: answers[key] for key in sorted(answers, key=lambda key: key.encode("utf-16-be", "surrogatepass"))}
    text = json.dumps(ordered, ensure_ascii=False, separators=(",", ":"))
    # JSON.stringify escapes unpaired UTF-16 surrogates; normal Unicode stays
    # UTF-8, including emoji and U+2028/U+2029.
    text = "".join("\\u%04x" % ord(char) if 0xd800 <= ord(char) <= 0xdfff else char for char in text)
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def async_hash_receipt(state, request):
    source = next((card for turn in state_turns(state) for item in turn.get("items") or [] if isinstance(item, dict)
                   for card in [async_source(turn, item)] if card and card["sourceItemId"] == request["expectedSourceItemId"] and
                   card["turnId"] == request["expectedTurnId"]), None)
    if source is None: return None
    questions = {question["id"]: question for question in source["allQuestions"]}
    for turn in state_turns(state):
        for item in turn.get("items") or []:
            if not isinstance(item, dict): continue
            client_id = item.get("clientUserMessageId") if item.get("type") == "steeringUserMessage" else item.get("clientId")
            if client_id != request["clientMessageId"]: continue
            entries = reply_entries(item)
            if not entries or len({entry["questionItemId"] for entry in entries}) != len(entries): continue
            if any(entry["questionItemId"] not in questions or entry["question"] != questions[entry["questionItemId"]]["question"] or
                   not plain_text(entry["answer"]) or not entry["answer"].strip() for entry in entries): continue
            answers = {entry["questionItemId"]: [entry["answer"]] for entry in entries}
            if canonical_answers_hash(answers) != request["expectedAnswerHash"]: continue
            delivery = item.get("targetTurnId") if item.get("type") == "steeringUserMessage" else turn.get("turnId")
            if not base.valid_uuid(delivery): continue
            if any(set(answers) & {q["id"] for q in card["questions"]} for card in async_requests(state)): continue
            return delivery
    return None


class QuestionProtocol(base.PipeProtocol):
    def receive(self):
        size = struct.unpack("<I", self.read_exact(4))[0]
        if not 0 < size <= MAX_FRAME:
            base.fail("QUESTION_SNAPSHOT_TOO_LARGE", "原桌面问题快照超出限制。")
        try:
            message = json.loads(self.read_exact(size).decode("utf-8"))
        except (ValueError, UnicodeError):
            base.fail("PIPE_PROTOCOL_INVALID", "问题响应格式无效。")
        self.check_identity()
        if not isinstance(message, dict):
            base.fail("PIPE_PROTOCOL_INVALID", "问题响应格式无效。")
        return message

    def request(self, method, params, client_id="initializing-client", version=0, owner=None, before_write=None):
        rid = str(uuid.uuid4())
        message = {"type": "request", "requestId": rid, "sourceClientId": client_id, "version": version,
                   "method": method, "params": params, "timeoutMs": self.remaining_ms(ceiling=5000)}
        if owner is not None: message["targetClientId"] = owner
        # Encode and bound the message first: a request refused locally was
        # never written and must not mark the answer as uncertain.
        data = self.encode(message)
        self.check_identity()
        if before_write: before_write()
        self.write(message, data)
        for _ in range(base.MAX_RESPONSE_FRAMES):
            value = self.receive()
            if value.get("type") == "client-discovery-request" and base.valid_uuid(value.get("requestId")):
                self.write({"type": "client-discovery-response", "requestId": value["requestId"], "response": {"canHandle": False}})
                continue
            if value.get("type") != "response" or value.get("requestId") != rid: continue
            if value.get("resultType") == "error":
                code = {"no-client-found": "THREAD_OWNER_UNAVAILABLE", "request-version-mismatch": "PIPE_PROTOCOL_UNSUPPORTED"}.get(value.get("error"), "PIPE_REQUEST_FAILED")
                base.fail(code, "原桌面未确认问题请求。")
            if value.get("resultType") != "success" or value.get("method") != method or not base.valid_uuid(value.get("handledByClientId")) or not isinstance(value.get("result"), dict):
                base.fail("PIPE_PROTOCOL_INVALID", "问题请求响应无效。")
            if owner is not None and value["handledByClientId"] != owner:
                base.fail("QUESTION_OWNER_CHANGED", "问题所有者已变化。")
            return value
        base.fail("PIPE_PROTOCOL_INVALID", "问题请求响应数量超限。")

    def following(self, client, owner, thread, enabled):
        self.check_identity()
        self.write({"type": "broadcast", "method": "thread-stream-following-changed", "sourceClientId": client,
                    "targetClientIds": [owner], "version": 1,
                    "params": {"conversationId": thread, "hostId": "local", "following": enabled}})
        self.is_following = enabled

    def snapshot(self, client, owner, thread):
        if getattr(self, "is_following", False):
            self.following(client, owner, thread, False)
        self.following(client, owner, thread, True)
        for _ in range(base.MAX_RESPONSE_FRAMES):
            message = self.receive()
            if message.get("type") == "client-discovery-request" and base.valid_uuid(message.get("requestId")):
                self.write({"type": "client-discovery-response", "requestId": message["requestId"], "response": {"canHandle": False}})
                continue
            if message.get("type") != "broadcast" or message.get("method") != "thread-stream-state-changed":
                continue
            p = message.get("params", {})
            if p.get("conversationId") != thread or p.get("hostId") != "local":
                continue
            if message.get("sourceClientId") != owner or message.get("version") != 11:
                base.fail("QUESTION_OWNER_CHANGED", "问题来源所有者或协议已变化。")
            change = p.get("change", {})
            if change.get("type") != "snapshot":
                continue
            state = change.get("conversationState")
            if not isinstance(state, dict) or state.get("id") != thread or not isinstance(state.get("requests"), list):
                base.fail("QUESTION_SNAPSHOT_INVALID", "原桌面问题身份无法确认。")
            return state
        base.fail("QUESTION_SNAPSHOT_UNAVAILABLE", "未读到指定会话的问题快照。")

    def submit(self, client, owner, thread, native_id, answers):
        # Base request ignores broadcasts; the answer acknowledgement is tiny.
        return self.request("thread-follower-submit-user-input", {"conversationId": thread, "requestId": native_id,
                            "response": {"answers": {key: {"answers": value} for key, value in answers.items()}}}, client, 1, owner)

    def submit_async(self, client, owner, state, request, before_write):
        thread = request["threadId"]
        turns = state_turns(state)
        active = [t for t in turns if t.get("status") == "inProgress"]
        if not turns or turns[-1].get("turnId") != request["expectedTurnId"] or len(active) > 1:
            base.fail("QUESTION_TURN_CHANGED", "原题所在回合已变化，未发送回答。")
        if active and active[0].get("turnId") != request["expectedTurnId"]:
            base.fail("QUESTION_TURN_CHANGED", "原题所在回合已变化，未发送回答。")
        if not active and (state.get("threadRuntimeStatus") or {}).get("type") == "active":
            base.fail("QUESTION_TURN_UNCONFIRMED", "原回合仍在切换，未发送回答。")
        prompt = ASYNC_PREFIX + "\n" + json.dumps(expected_reply(request), ensure_ascii=False, separators=(",", ":")) + "\n" + ASYNC_SUFFIX
        cwd = state.get("cwd")
        if not plain_text(cwd, 32760): base.fail("QUESTION_CONTEXT_UNCONFIRMED", "原会话工作目录尚未确认。")
        inputs = [{"type": "text", "text": prompt, "text_elements": []}]
        restore = {"id": request["clientMessageId"], "text": prompt, "createdAt": int(time.time() * 1000), "cwd": cwd,
                   "context": {"prompt": prompt, "turnTrigger": "send_user_message_async_question", "addedFiles": [],
                               "fileAttachments": [], "ideContext": None, "imageAttachments": [], "workspaceRoots": [cwd]}}
        if active:
            response = self.request("thread-follower-steer-turn", {"conversationId": thread, "input": inputs,
                                    "restoreMessage": restore, "attachments": [], "clientUserMessageId": request["clientMessageId"]},
                                    client, 1, owner, before_write)
            delivery = response["result"].get("result", {}).get("turnId")
            if delivery != request["expectedTurnId"]:
                base.fail("QUESTION_ANSWER_UNKNOWN", "原桌面没有确认原回合接收回答。")
        else:
            # The original UI starts a user turn on this same loaded thread when
            # an async question outlives its turn. This is never a retry/fallback
            # after a steer, and neither path contains a toolOutput delegation.
            response = self.request("thread-follower-start-turn", {"conversationId": thread, "turnStart": {
                "request": {"threadId": thread, "input": inputs, "clientUserMessageId": request["clientMessageId"],
                            "turnTrigger": "send_user_message_async_question"},
                "context": {"restoreMessage": restore, "attachments": [], "inheritThreadSettings": True}}}, client, 2, owner, before_write)
            delivery = response["result"].get("result", {}).get("turn", {}).get("id")
            if not base.valid_uuid(delivery):
                base.fail("QUESTION_ANSWER_UNKNOWN", "原桌面没有确认后续回合接收回答。")
        return delivery


def completed_answer(state, native_id, turn, answers):
    turns = list(state.get("turns") or [])
    entities = (state.get("turnHistory") or {}).get("history", {}).get("entitiesByKey", {})
    if isinstance(entities, dict):
        turns.extend(entities.values())
    for t in turns:
        if not isinstance(t, dict):
            continue
        for item in t.get("items") or []:
            if (isinstance(item, dict) and item.get("type") == "userInputResponse" and item.get("completed") is True
                    and item.get("turnId") == turn and item.get("requestId") == native_id and item.get("answers") == answers):
                return True
    return False


def run_request(request, win=None):
    handles, protocol, client, owner = [], None, None, None
    attempted = False
    try:
        allowed = {"operation", "binding", "threadId", "timeoutMs", "nativeRequestId", "expectedTurnId", "expectedQuestions", "answers", "expectedSourceItemId", "clientMessageId", "expectedAnswerHash"}
        if not isinstance(request, dict) or set(request) - allowed or request.get("operation") not in ("questions", "answer", "answer-async", "answer-async-status"):
            base.fail("INVALID_REQUEST", "问题请求字段无效。")
        operation = request["operation"]
        hash_status = "expectedAnswerHash" in request
        if hash_status and (operation != "answer-async-status" or not isinstance(request["expectedAnswerHash"], str) or
                            len(request["expectedAnswerHash"]) != 64 or any(c not in "0123456789abcdef" for c in request["expectedAnswerHash"]) or
                            set(request) & {"expectedQuestions", "answers"}):
            base.fail("INVALID_REQUEST", "只读回答摘要字段无效。")
        _, binding, timeout = base.validate_request({"operation": "probe", "binding": request.get("binding"),
                                                   "threadId": request.get("threadId"), "timeoutMs": request.get("timeoutMs", 7000)})
        if operation == "questions" and set(request) & {"nativeRequestId", "expectedTurnId", "expectedQuestions", "answers", "expectedSourceItemId", "clientMessageId"}:
            base.fail("INVALID_REQUEST", "只读问题查询不能携带回答。")
        if operation == "answer" and set(request) & {"expectedSourceItemId", "clientMessageId"}:
            base.fail("INVALID_REQUEST", "阻塞问题不能携带异步输入字段。")
        if operation in ("answer-async", "answer-async-status") and ("nativeRequestId" in request or not base.valid_uuid(request.get("clientMessageId")) or
                not base.valid_uuid(request.get("expectedTurnId")) or not plain_text(request.get("expectedSourceItemId"), 200) or
                any(ord(c) < 32 for c in request["expectedSourceItemId"])):
            base.fail("INVALID_REQUEST", "异步问题身份无效。")
        thread = request["threadId"]
        win = win or base.Win32()
        process = win.open_process(binding["pid"]); handles.append(process)
        pipes = []
        def check():
            identity = win.identity(process)
            if base.normalized_exe(identity["exe"]) != base.normalized_exe(binding["executable"]) or identity["createdAt"] != binding["createdAt"]:
                base.fail("IDENTITY_MISMATCH", "原桌面身份已变化。")
            if any(win.pipe_server_pid(h) != binding["pid"] for h in pipes):
                base.fail("PIPE_IDENTITY_MISMATCH", "问题管道不属于原桌面。")
            return {"pid": binding["pid"], **identity}
        check()
        for name in (binding["appToolsPipePath"], base.COORDINATION_PIPE):
            handle = win.open_pipe(name); handles.append(handle); pipes.append(handle); check()
        protocol = QuestionProtocol(win, pipes[1], time.monotonic() + timeout / 1000, check)
        initialized = protocol.request("initialize", {"clientType": "aimix"})
        client = initialized["result"].get("clientId")
        if not base.valid_uuid(client) or initialized["handledByClientId"] != client:
            base.fail("PIPE_PROTOCOL_INVALID", "问题连接身份无效。")
        discovered = protocol.request("thread-owner-discovery", {"hostId": "local", "conversationId": thread}, client, 1)
        owner = discovered["handledByClientId"]
        if owner == client:
            base.fail("THREAD_OWNER_UNAVAILABLE", "不能将问题适配器作为会话所有者。")
        state = protocol.snapshot(client, owner, thread)
        requests = [q for q in (clean_request(v, thread) for v in state["requests"]) if q is not None]
        if len(requests) > 8:
            base.fail("QUESTION_LIMIT", "待答问题数量超限。")
        if operation == "questions":
            asynchronous = async_requests(state)
            if len(asynchronous) > 8: base.fail("QUESTION_LIMIT", "待答问题数量超限。")
            return {"ok": True, "code": "CODEX_QUESTIONS_READ", "uncertain": False, "identity": check(), "threadId": thread,
                    "requests": requests, "asyncRequests": asynchronous}
        if operation in ("answer-async", "answer-async-status"):
            def outcome(delivery=None, confirmed=False):
                return {"ok": True, "code": "CODEX_QUESTION_ANSWERED" if confirmed else "CODEX_QUESTION_ANSWER_QUEUED", "uncertain": False,
                        "identity": check(), "threadId": thread, "clientMessageId": request["clientMessageId"], "deliveryTurnId": delivery}
            if hash_status:
                # Persistent recovery has only the original receipt identity and
                # answer digest. This branch cannot reach any send method.
                receipt = async_hash_receipt(state, request)
                return outcome(receipt, receipt is not None)
            source = next((card for turn in state_turns(state) for item in turn.get("items") or [] if isinstance(item, dict)
                           for card in [async_source(turn, item)] if card and card["sourceItemId"] == request["expectedSourceItemId"] and
                           card["turnId"] == request["expectedTurnId"]), None)
            expected = request.get("expectedQuestions")
            if source is None or not isinstance(expected, list) or not expected or len(expected) > 8 or any(q not in source["allQuestions"] for q in expected):
                base.fail("QUESTION_CHANGED", "原异步问题已变化，未发送回答。")
            answers = request.get("answers")
            if not isinstance(answers, dict) or set(answers) != {q["id"] for q in expected} or len(answers) != len(expected) or len(json.dumps(answers)) > 28000 or any(
                    not isinstance(values, list) or len(values) != 1 or not plain_text(values[0]) or not values[0].strip() for values in answers.values()):
                base.fail("INVALID_QUESTION_ANSWERS", "异步问题回答不完整。")
            receipt = async_receipt(state, request)
            if receipt: return outcome(receipt, True)
            if operation == "answer-async-status": return outcome()
            selected = next((q for q in async_requests(state) if q["sourceItemId"] == request["expectedSourceItemId"] and q["turnId"] == request["expectedTurnId"]), None)
            if selected is None or selected["questions"] != expected:
                base.fail("QUESTION_CHANGED", "原问题已有部分回答或已变化，请刷新。")
            if state["requests"]:
                base.fail("QUESTION_BLOCKED", "原会话有阻塞请求，未把回答当成普通消息提交。")
            def mark_answer():
                nonlocal attempted
                attempted = True
            delivery = protocol.submit_async(client, owner, state, request, mark_answer)
            # A successful native send is retained as queued if the following
            # snapshot is not updated yet. Never resend to make the card close.
            for attempt in range(3):
                try:
                    after = protocol.snapshot(client, owner, thread)
                except base.PipeError as error:
                    if error.code in ("PIPE_TIMEOUT", "QUESTION_SNAPSHOT_UNAVAILABLE"): return outcome(delivery)
                    raise
                receipt = async_receipt(after, request)
                if receipt: return outcome(receipt, True)
                if attempt < 2: time.sleep(0.08)
            return outcome(delivery)
        selected = next((q for q in requests if q["nativeRequestId"] == request.get("nativeRequestId")
                         and type(q["nativeRequestId"]) is type(request.get("nativeRequestId"))), None)
        if selected is None or selected["turnId"] != request.get("expectedTurnId") or selected["questions"] != request.get("expectedQuestions"):
            base.fail("QUESTION_CHANGED", "问题已回答或已变化，请刷新。")
        answers = request.get("answers")
        if not isinstance(answers, dict) or len(json.dumps(answers, separators=(",", ":"))) > 28000 or set(answers) != {q["id"] for q in selected["questions"]}:
            base.fail("INVALID_QUESTION_ANSWERS", "问题回答不完整。")
        if any(not isinstance(v, list) or len(v) != 1 or not plain_text(v[0]) or not v[0].strip() for v in answers.values()):
            base.fail("INVALID_QUESTION_ANSWERS", "回答内容无效。")
        check(); attempted = True
        response = protocol.submit(client, owner, thread, selected["nativeRequestId"], answers)
        if response["result"].get("ok") is not True:
            base.fail("QUESTION_ANSWER_UNKNOWN", "原桌面未确认回答。")
        after = protocol.snapshot(client, owner, thread)
        remains = any(q is not None and q["nativeRequestId"] == selected["nativeRequestId"] for q in (clean_request(v, thread) for v in after["requests"]))
        if remains or not completed_answer(after, selected["nativeRequestId"], selected["turnId"], answers):
            base.fail("QUESTION_ANSWER_UNKNOWN", "回答提交后等待状态尚未确认。")
        return {"ok": True, "code": "CODEX_QUESTION_ANSWERED", "uncertain": False, "identity": check(), "threadId": thread}
    except base.PipeError as error:
        return {"ok": False, "code": "QUESTION_ANSWER_UNKNOWN" if attempted else error.code, "uncertain": attempted}
    except Exception:
        return {"ok": False, "code": "QUESTION_ANSWER_UNKNOWN" if attempted else "QUESTION_QUERY_FAILED", "uncertain": attempted}
    finally:
        if protocol is not None and client is not None and owner is not None:
            try: protocol.following(client, owner, request["threadId"], False)
            except Exception: pass
        if win is not None:
            for handle in reversed(handles):
                try: win.close(handle)
                except Exception: pass


if __name__ == "__main__":
    try:
        raw = sys.stdin.buffer.readline(65537)
        if len(raw) > 65536: raise ValueError("oversized")
        value = run_request(json.loads(raw.decode("utf-8")))
    except Exception:
        value = {"ok": False, "code": "INVALID_REQUEST", "uncertain": False}
    payload = (json.dumps(value, ensure_ascii=True) + "\n").encode("ascii")
    if len(payload) > MAX_OUTPUT:
        value = {"ok": False, "code": "QUESTION_RESPONSE_TOO_LARGE", "uncertain": False}
        payload = (json.dumps(value) + "\n").encode("ascii")
    offset = 0
    while offset < len(payload):
        count = os.write(sys.stdout.fileno(), payload[offset:])
        if not count: raise OSError("helper output made no progress")
        offset += count
    sys.exit(0 if value["ok"] else 2)
