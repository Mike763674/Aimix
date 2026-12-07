"""Synthetic composer fixture. Does not initialize COM or activate an app."""
import copy
import importlib.util
import sys
import time
import unittest

spec = importlib.util.spec_from_file_location("create", sys.argv.pop(1))
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
BINDING = dict(pid=4242, executable=r"C:\Programs\Codex\Codex.exe", createdAt="134374099725817461",
               appToolsPipePath=r"\\.\pipe\codex-app-tools-44444444-4444-4444-8444-444444444444")
PROJECT = dict(id="original-project", name="Same name", path=r"C:\OriginalProject")
PROMPT = "验证当前会话权限，保持原配置。"


def request(project=PROJECT, mode="full-access"):
    return dict(operation="create", binding=BINDING, requestId="create-001", prompt=PROMPT,
                expectedPromptHash=m.digest(PROMPT), project=project, expectedPermission=mode)


class PlanConfirmationTree:
    def __init__(self):
        self.title = "实施此计划？"
        self.editors = ["feedback"]
        self.labels = {"feedback": "否，并告诉 ChatGPT 应该如何做得不同", "yes": "是，实施此计划",
                       "ignore": "忽略", "skip": "跳过"}
        self.text_value = ""
        self.dialogs = []
        self.attachments = []
        self.actions = ["ignore", "skip"]
        self.buttons = list(enumerate(["切换模式，当前模式：Codex", "聊天操作", "计划", "下载套餐"]))
    def parent(self, element): return "form" if element == "feedback" else "document"
    def same_element(self, a, b): return a == b
    def visible(self, element): return True
    def enabled(self, element): return True
    def text(self, element): return self.text_value
    def name(self, element): return self.title if element == "heading" else self.labels[element]
    def find(self, root, kind, limit):
        return {("document", 50032): self.dialogs, ("document", 50004): self.editors,
                ("form", 50013): ["yes"], ("form", 50020): ["heading"],
                ("form", 50000): self.actions, ("feedback", 50006): self.attachments}.get((root,kind), [])


class Desktop:
    def __init__(self, **changes):
        self.state = dict(mode="codex", newPage=True, dialogOpen=False, editorReadable=True, editorText="",
                          permissionMode="full-access", modelSelection="GPT-6.2 Astra Ultra", project=copy.deepcopy(PROJECT), projectSelectionKnown=True,
                          projectlessVisible=False, projectLabelMatches=True, sendEnabled=True, sendInvokable=True, executionEnvironment="local")
        self.state.update(changes)
        self.events = []
        self.sent = 0
        self.closed = False
        self.fail_send = False
        self.after_prefill = None

    def verify(self):
        self.events.append("verify")
        return dict(pid=BINDING["pid"], exe=BINDING["executable"], createdAt=BINDING["createdAt"])
    def probe(self): self.events.append("probe")
    def new_project(self, project): self.events.append(("project", project))
    def fill_prompt(self, text):
        self.events.append(("fill", text))
        assert self.state["editorText"] == "", "must not overwrite a retained new-chat draft"
        self.state["editorText"] = text
        if self.after_prefill: self.state.update(self.after_prefill)
    def new_standalone(self):
        self.events.append("standalone")
        self.state.update(project=None, projectlessVisible=True)
    def wait_new_composer(self, request): self.events.append("wait-new"); return self.snapshot()
    def wait_prompt(self, text): self.events.append("wait-prompt"); return self.snapshot()
    def snapshot(self): self.events.append("read"); return copy.deepcopy(self.state)
    def invoke_send(self):
        self.sent += 1
        self.events.append("send")
        if self.fail_send: m.fail("CREATE_UIA_CALL_FAILED")
    def close(self): self.closed = True


class Cases(unittest.TestCase):
    def test_current_chinese_attachment_label_stops_at_the_small_composer(self):
        class Tree:
            def __init__(self, label): self.label = label; self.parents = []; self.finds = []
            def parent(self, element):
                self.parents.append(element)
                if element != "permission": m.fail("CREATE_UIA_LIMIT")
                return "composer"
            def find(self, element, kind, limit):
                self.finds.append((element, kind, limit))
                return ["editor"] if kind == 50004 else ["permission", "attach", "send"]
            def visible(self, element): return True
            def enabled(self, element): return True
            def name(self, element): return {"permission": "更改权限", "attach": self.label, "send": "发送"}[element]
        for label in ("添加文件等内容", "添加文件和更多", "Add files and more"):
            tree = Tree(label)
            frame, editor, send, actions = m.find_composer(tree, "permission")
            self.assertEqual((frame, editor, send), ("composer", "editor", "send"))
            self.assertEqual(tree.parents, ["permission"])
            self.assertEqual(tree.finds, [("composer", 50004, 40), ("composer", 50000, 150)])
        # Similar prose or a renamed control is not an authorized attachment
        # button; the original bounded search still refuses a large ancestor.
        for label in ("添加文件等内容的说明", "Add files and more settings", "unknown"):
            with self.assertRaisesRegex(m.CreateError, "CREATE_UIA_LIMIT"):
                m.find_composer(Tree(label), "permission")

    def test_com_snapshot_objects_are_released_without_raising_or_bypassing_the_cap(self):
        com = object.__new__(m.Com)
        com.owned = [m.PTR(1), m.PTR(2)]; com.core_count = 2
        released = []; com.release = lambda pointer: released.append(pointer.value)
        for _ in range(120):
            com.reset_snapshot()
            for number in range(3, 203): com.own(m.PTR(number))
            self.assertEqual(len(com.owned), 202)
        self.assertNotIn(1, released); self.assertNotIn(2, released)
        self.assertEqual(len(released), 119 * 200)
        com.reset_snapshot(); self.assertEqual(len(com.owned), 2)
        com.owned.extend(m.PTR(number) for number in range(3, 20001))
        with self.assertRaisesRegex(m.CreateError, "CREATE_UIA_LIMIT"): com.own(m.PTR(30000))
        self.assertEqual(len(com.owned), 20000); self.assertEqual(released[-1], 30000)

    def test_snapshot_failure_invalidates_previous_send_and_editor_before_release(self):
        desktop = object.__new__(m.WindowsDesktop)
        desktop.send = "stale-send"; desktop.editor = "stale-editor"; desktop.document = "stale-document"
        desktop.hwnd = 123; desktop.verify = lambda: None
        class Com:
            resets = 0
            def reset_snapshot(self):
                self.resets += 1
                assert desktop.send is None and desktop.editor is None and desktop.document is None
        class User:
            def IsWindowEnabled(self, hwnd): return False
        desktop.com = Com(); desktop.user = User()
        with self.assertRaisesRegex(m.CreateError, "CREATE_DIALOG_OPEN"): desktop.snapshot()
        self.assertEqual(desktop.com.resets, 1)

    def test_owner_project_selection_is_exact_and_never_falls_back_to_another_owner(self):
        owner, other = "a" * 64, "b" * 64
        projects = {PROJECT["id"]: dict(id=PROJECT["id"], name=PROJECT["name"], rootPaths=[PROJECT["path"]])}
        selection = dict(type="local", projectId=PROJECT["id"])
        legacy = {"selected-project": selection, "local-projects": projects}
        self.assertEqual(m.desktop_project(legacy), PROJECT)
        current = dict(legacy, **{"electron-renderer-content-owner": owner,
            "electron-owner-value:selected-project:" + owner: selection,
            "electron-owner-value:selected-project:" + other: dict(type="remote", projectId="unrelated")})
        current["selected-project"] = None
        self.assertEqual(m.desktop_project(current), PROJECT)
        current["electron-owner-value:selected-project:" + owner] = None
        self.assertIsNone(m.desktop_project(current))
        del current["electron-owner-value:selected-project:" + owner]
        for altered in [current, dict(legacy, **{"electron-renderer-content-owner": "invalid"}),
                        dict(legacy, **{"electron-renderer-content-owner": owner})]:
            with self.assertRaisesRegex(m.CreateError, "CREATE_PROJECT_STATE_UNAVAILABLE"): m.desktop_project(altered)
        for selected in [dict(type="remote", projectId=PROJECT["id"]), dict(type="local", projectId="missing")]:
            with self.assertRaises(m.CreateError): m.desktop_project(dict(legacy, **{"selected-project": selected}))

    def test_owner_project_cannot_accept_multiple_roots_or_unmatched_names_ids_paths(self):
        selection = dict(type="local", projectId=PROJECT["id"])
        project = dict(id=PROJECT["id"], name=PROJECT["name"], rootPaths=[PROJECT["path"]])
        for altered in [dict(project, id="other"), dict(project, name=""), dict(project, rootPaths=[PROJECT["path"], r"C:\Other"]),
                        dict(project, rootPaths=[r"\\server\share"]), dict(project, rootPaths=[r"C:\Root\..\Other"])]:
            with self.assertRaisesRegex(m.CreateError, "CREATE_PROJECT_STATE_UNAVAILABLE"):
                m.desktop_project({"selected-project": selection, "local-projects": {PROJECT["id"]: altered}})

    def test_current_location_translation_requires_exact_local_label_without_cloud_or_worktree(self):
        class Labels:
            def __init__(self, values): self.values = values
            def find(self, button, kind, limit):
                assert kind == 50020 and limit == 30
                return self.values
            def name(self, value): return value
        for button, label in [("位置", "此计算机"), ("工作位置", "本机"), ("Work in", "This computer")]:
            self.assertEqual(m.composer_environment(Labels([label]), [("location", button)]), ("local", True))
        for labels in [[], ["Cloud"], ["云端"], ["工作树"], ["此计算机", "Cloud"], ["此计算机", "工作树"]]:
            self.assertEqual(m.composer_environment(Labels(labels), [("location", "位置")]), ("unknown", True))
        self.assertEqual(m.composer_environment(Labels(["此计算机"]), [("a", "位置"), ("b", "Work in")]), ("unknown", True))
        self.assertEqual(m.composer_environment(Labels(["此计算机"]), [("a", "位置"), ("b", "Create worktree")]), ("unknown", True))
        self.assertEqual(m.composer_environment(Labels(["此计算机"]), []), ("unknown", False))

    def test_current_project_label_translation_still_matches_the_exact_selected_name(self):
        for prefix in ("切换项目：", "更改项目：", "Change project: "):
            self.assertTrue(m.project_label_matches([prefix + PROJECT["name"]], PROJECT))
        for names in [["切换项目：" + PROJECT["name"] + " other"], [PROJECT["name"]], ["Switch project: " + PROJECT["name"]], []]:
            self.assertFalse(m.project_label_matches(names, PROJECT))
        self.assertFalse(m.project_label_matches(["切换项目：" + PROJECT["name"]], None))

    def test_placeholder_requires_structural_marker_and_same_literal_draft_stays_nonempty(self):
        class Tree:
            def __init__(self, decorative): self.decorative = decorative; self.uia = "uia"
            def pattern(self, element, pattern): return "value"
            def number(self, pointer, slot): return 0
            def string(self, pointer, slot):
                if pointer == "value" and slot == 4: return "Work with Codex\n"
                if slot == 30: return {"editor": "ProseMirror", "break": "ProseMirror-trailingBreak", "group": "placeholder" if self.decorative else "ordinary-text"}.get(pointer, "")
                return ""
            def find(self, element, kind, limit): return ["text", "break"]
            def out(self, pointer, slot, types=(), args=()):
                if pointer == "uia": return "walker"
                return {"text": "group", "group": "editor"}[args[0]]
            def same_element(self, first, second): return first == second
            def name(self, pointer): return "Work with Codex"
        self.assertEqual(m.Com.text(Tree(True), "editor"), "")
        self.assertEqual(m.Com.text(Tree(False), "editor"), "Work with Codex")

    def test_new_page_waits_for_same_project_and_permission_to_settle(self):
        body = request()
        first = Desktop(project=dict(PROJECT, id="old-selection")).state
        second = Desktop(permissionMode="default").state
        final = Desktop().state
        class Waiting:
            deadline = time.monotonic() + 3
            def __init__(self): self.states = [first, second, final]; self.reads = 0
            def snapshot(self): self.reads += 1; return self.states.pop(0)
        waiting = Waiting()
        self.assertEqual(m.WindowsDesktop.wait_new_composer(waiting, body), final)
        self.assertEqual(waiting.reads, 3)

    def test_project_button_is_scoped_to_one_named_project_row(self):
        class Buttons:
            def __init__(self): self.rows = ["folder"]
            def find(self, parent, control, limit=1000):
                if parent == "document": return ["chat", *self.rows, "global", "wrong"]
                return ["start"] if parent in self.rows else []
            def name(self, node):
                return {"folder": PROJECT["name"], "also-folder": PROJECT["name"], "chat": PROJECT["name"],
                        "global": "New chat", "wrong": "Start new chat in another project",
                        "start": "在 " + PROJECT["name"] + " 中开始新聊天"}[node]
            def enabled(self, node): return node == "start"
            def pattern(self, node, pattern_id):
                assert node == "start" and pattern_id == 10000
                return "selected-project-action"
            def call(self, action, method):
                assert action == "selected-project-action" and method == 3
                clicks.append(action)
        buttons = Buttons(); clicks = []
        class Window:
            com = buttons; document = "document"
            def verify(self): pass
        m.WindowsDesktop.new_project(Window(), PROJECT)
        self.assertEqual(len(clicks), 1)
        for rows in [[], ["folder", "also-folder"]]:
            buttons.rows = rows
            with self.assertRaisesRegex(m.CreateError, "CREATE_PROJECT_ACTION_UNAVAILABLE"):
                m.WindowsDesktop.new_project(Window(), PROJECT)
        self.assertEqual(len(clicks), 1)

    def test_model_label_must_be_unique_and_message_readback_retries_a_repaint(self):
        self.assertEqual(m.composer_model(["GPT-6.2 Astra Ultra", "切换项目：demo"]), "GPT-6.2 Astra Ultra")
        self.assertIsNone(m.composer_model(["Change permissions", "gpt text example"]))
        self.assertIsNone(m.composer_model(["GPT-6.2 Astra", "GPT-6.2 Sol"]))
        class Waiting:
            deadline = time.monotonic() + 3; create_request = request()
            reads = 0
            def snapshot(self):
                self.reads += 1
                if self.reads == 1: m.fail("CREATE_UIA_CALL_FAILED")
                return Desktop(editorText=PROMPT).state
        window = Waiting()
        m.WindowsDesktop.wait_prompt(window, PROMPT)
        self.assertEqual(window.reads, 2)

    def test_probe_never_activates_a_window_or_sends(self):
        desktop = Desktop()
        result = m.run_request(dict(operation="probe", binding=BINDING), desktop)
        self.assertEqual(result["code"], "CODEX_UI_CREATE_READY")
        self.assertEqual(desktop.events, ["verify", "probe"])
        self.assertEqual(desktop.sent, 0)

    def test_project_creation_prefills_only_after_empty_check_and_sends_once(self):
        for mode in ("full-access", "default", "read-only"):
            desktop = Desktop(permissionMode=mode)
            result = m.run_request(request(mode=mode), desktop)
            self.assertEqual(result["code"], "CODEX_UI_CREATE_SUBMITTED", result)
            self.assertTrue(result["submitted"]); self.assertFalse(result["uncertain"])
            self.assertEqual(result["permission"]["mode"], mode)
            self.assertEqual(result["project"], dict(PROJECT, verified=True))
            self.assertEqual(desktop.sent, 1)
            actions = [event for event in desktop.events if isinstance(event, tuple)]
            self.assertEqual(actions, [("project", PROJECT), ("fill", PROMPT)])
            self.assertEqual(result["modelSelection"], "GPT-6.2 Astra Ultra")
            self.assertEqual(desktop.events[-3:], ["verify", "send", "verify"])

    def test_existing_home_draft_never_gets_prefilled_or_sent(self):
        desktop = Desktop(editorText="Original user draft")
        result = m.run_request(request(), desktop)
        self.assertEqual(result["code"], "CREATE_EXISTING_DRAFT")
        self.assertFalse(result["uncertain"]); self.assertEqual(desktop.sent, 0)
        self.assertEqual(desktop.state["editorText"], "Original user draft")
        self.assertEqual(len([e for e in desktop.events if isinstance(e, tuple)]), 0)

    def test_full_access_is_observed_not_selected_or_forced(self):
        desktop = Desktop(permissionMode="default")
        result = m.run_request(request(), desktop)
        self.assertEqual(result["code"], "CREATE_PERMISSION_MISMATCH")
        self.assertEqual(desktop.sent, 0)
        self.assertEqual(desktop.state["permissionMode"], "default")

    def test_attachment_only_draft_is_neither_overwritten_nor_sent(self):
        desktop = Desktop(attachmentsPresent=True)
        result = m.run_request(request(), desktop)
        self.assertEqual(result["code"], "CREATE_EXISTING_ATTACHMENTS")
        self.assertEqual(desktop.sent, 0)
        self.assertFalse(any(isinstance(event, tuple) for event in desktop.events))

    def test_same_project_name_with_other_id_or_path_does_not_match(self):
        for project in [dict(PROJECT, id="other-id"), dict(PROJECT, path=r"C:\OtherProject")]:
            desktop = Desktop(project=project)
            result = m.run_request(request(), desktop)
            self.assertEqual(result["code"], "CREATE_PROJECT_MISMATCH")
            self.assertEqual(desktop.sent, 0)

    def test_projectless_requires_explicit_standalone_command_and_empty_selection(self):
        desktop = Desktop()
        result = m.run_request(request(project=None), desktop)
        self.assertEqual(result["code"], "CODEX_UI_CREATE_SUBMITTED", result)
        self.assertIsNone(result["project"]); self.assertTrue(result["projectlessVerified"])
        self.assertIn("standalone", desktop.events); self.assertEqual(desktop.sent, 1)
        desktop = Desktop(); desktop.after_prefill = dict(project=PROJECT, projectlessVisible=False)
        result = m.run_request(request(project=None), desktop)
        self.assertEqual(result["code"], "CREATE_PROJECTLESS_UNCONFIRMED")
        self.assertEqual(desktop.sent, 0)

    def test_fresh_readback_refuses_changed_permission_prompt_or_sidepane(self):
        for change, code in [(dict(permissionMode="read-only"), "CREATE_PERMISSION_MISMATCH"),
                             (dict(modelSelection="GPT-6.2 Sol"), "CREATE_MODEL_UNCONFIRMED"),
                             (dict(editorText="different text"), "CREATE_PROMPT_MISMATCH"),
                             (dict(newPage=False), "CREATE_COMPOSER_UNCONFIRMED"),
                             (dict(dialogOpen=True), "CREATE_COMPOSER_UNCONFIRMED"),
                             (dict(executionEnvironment="worktree"), "CREATE_ENVIRONMENT_UNCONFIRMED"),
                             (dict(attachmentsPresent=True), "CREATE_EXISTING_ATTACHMENTS"),
                             (dict(sendInvokable=False), "CREATE_SEND_UNAVAILABLE")]:
            desktop = Desktop(); desktop.after_prefill = change
            result = m.run_request(request(), desktop)
            self.assertEqual(result["code"], code)
            self.assertEqual(desktop.sent, 0); self.assertFalse(result["uncertain"])

    def test_failed_send_remains_unknown_and_never_retries(self):
        desktop = Desktop(); desktop.fail_send = True
        result = m.run_request(request(), desktop)
        self.assertFalse(result["ok"]); self.assertTrue(result["uncertain"])
        self.assertEqual(desktop.sent, 1)

    def test_hash_is_checked_before_input_and_unicode_prompts_need_no_uri_encoding(self):
        desktop = Desktop(); body = request(); body["expectedPromptHash"] = "0" * 64
        result = m.run_request(body, desktop)
        self.assertEqual(result["code"], "INVALID_CREATE_REQUEST"); self.assertEqual(desktop.events, [])
        body["prompt"] = "文" * 4000; body["expectedPromptHash"] = m.digest(body["prompt"])
        self.assertTrue(m.run_request(body, desktop)["submitted"])


class PlanConfirmationCreationTests(unittest.TestCase):
    def test_exact_empty_plan_confirmation_is_source_only(self):
        com = PlanConfirmationTree()
        before = m.plan_confirmation_source(com, "document", com.buttons)
        self.assertTrue(before["editorReadable"])
        self.assertEqual(before["editorText"], "")
        with self.assertRaisesRegex(m.CreateError, "CREATE_COMPOSER_UNCONFIRMED"):
            m.assert_composer(before, request())
        class Origin(Desktop):
            def snapshot(self):
                if not self.events.count(("project", PROJECT)): return copy.deepcopy(before)
                return super().snapshot()
        desktop = Origin()
        result = m.run_request(request(), desktop)
        self.assertEqual(result["code"], "CODEX_UI_CREATE_SUBMITTED")
        self.assertEqual(desktop.sent, 1)
        self.assertEqual(result["modelSelection"], desktop.state["modelSelection"])
        self.assertEqual(result["permission"]["mode"], "full-access")
        for changes, code in [(dict(permissionMode="read-only"), "CREATE_PERMISSION_MISMATCH"),
                              (dict(editorText="destination draft"), "CREATE_EXISTING_DRAFT")]:
            desktop = Origin(**changes)
            self.assertEqual(m.run_request(request(), desktop)["code"], code)
            self.assertEqual(desktop.sent, 0)

    def test_plan_confirmation_source_preserves_drafts_and_refuses_other_forms(self):
        com = PlanConfirmationTree()
        com.text_value = "pending feedback"
        self.assertEqual(m.plan_confirmation_source(com, "document", com.buttons)["editorText"], "pending feedback")
        com.attachments = ["file"]
        self.assertTrue(m.plan_confirmation_source(com, "document", com.buttons)["attachmentsPresent"])
        for attr, value in [("title", "Approve command?"), ("editors", ["feedback","second"]),
                            ("actions", ["skip"]), ("buttons", list(enumerate(["切换模式，当前模式：Codex", "聊天操作", "计划"])))]:
            com = PlanConfirmationTree(); setattr(com, attr, value)
            self.assertIsNone(m.plan_confirmation_source(com, "document", com.buttons))
        com = PlanConfirmationTree(); com.dialogs = ["permission"]
        with self.assertRaisesRegex(m.CreateError, "CREATE_DIALOG_OPEN"):
            m.plan_confirmation_source(com, "document", com.buttons)


unittest.main()
