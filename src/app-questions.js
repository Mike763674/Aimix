'use strict';

// Answering an AI's questions from the phone, moved out of src/app.js unchanged. Everything it shares with the
// rest of the workbench (state, DOM helpers, other features) is reached through
// `shared`, whose getters and setters app.js defines over its own bindings.
(function (root) {
  root.AImixAppQuestions = Object.freeze({ create(shared) {
    let questionLoading = false;
    let questionRefreshQueued = false;
    let questionSignature = '';
    let questionInputs = [];
    let questionEpoch = 0;
    let questionPage = 0;
    let questionNavigation = null;
    const questionDraftKey = 'aimix:codex-question-draft';
    const completedQuestions = new Set();
    const questionErrors = new Map();
    const codexQuestionErrors = new Map([
    ['CODEX_QUESTION_NAVIGATION_UNAVAILABLE', '电脑端暂时无法打开这张问题卡。请确认 Codex 窗口已打开后重新同步。'],
    ['UI_ANSWER_CARD_UNAVAILABLE', '电脑上的问题卡暂未就绪，回答未提交。请稍后重新同步再试。'],
    ['QUESTION_CHANGED', '这张问题卡已更新或已结束，请重新同步。'],
    ['QUESTION_AMBIGUOUS', '电脑端有多张相同的问题卡，请在 Codex 中核对后重新同步。']
  ]);
    const answerDiagnosticCodes = new Set([
    'UI_ANSWER_HELPER_UNAVAILABLE', 'UI_ANSWER_TRANSPORT_FAILED', 'UI_ANSWER_TIMEOUT', 'UI_ANSWER_FAILED', 'INVALID_UI_ANSWER_RESPONSE',
    'CREATE_UIA_CALL_FAILED', 'CREATE_UIA_UNAVAILABLE', 'CREATE_UIA_LIMIT', 'UI_STOP_LINK_UNAVAILABLE', 'UI_STOP_CLIPBOARD_BUSY',
    'UI_STOP_CLIPBOARD_CHANGED', 'UI_STOP_CLIPBOARD_FORMAT', 'UI_STOP_CLIPBOARD_UNAVAILABLE', 'UI_STOP_CLIPBOARD_RESTORE_FAILED',
    'QUESTION_HELPER_UNAVAILABLE', 'QUESTION_CONTROL_TIMEOUT', 'QUESTION_HELPER_IO_FAILED', 'QUESTION_RESPONSE_TOO_LARGE',
    'QUESTION_BLOCKED', 'QUESTION_LIMIT', 'QUESTION_QUERY_FAILED', 'QUESTION_SNAPSHOT_INVALID', 'QUESTION_SNAPSHOT_TOO_LARGE',
    'CODEX_HELPER_IO_FAILED', 'CODEX_HELPER_UNAVAILABLE', 'CODEX_CONTROL_TIMEOUT', 'CODEX_RESPONSE_TOO_LARGE',
    'IDENTITY_MISMATCH', 'PIPE_IDENTITY_MISMATCH', 'PIPE_PROTOCOL_INVALID', 'PIPE_PROTOCOL_UNSUPPORTED',
    'PIPE_REQUEST_FAILED', 'PIPE_TIMEOUT', 'THREAD_OWNER_UNAVAILABLE', 'INVALID_NATIVE_RESPONSE'
  ]);
    function answerRefusalMessage(code) {
      const reason = shared.answerRefusalReasons.get(code);
      if (reason) return reason + '回答尚未提交，手机草稿已保留。';
      return '电脑确认回答尚未提交，手机草稿已保留。' + (answerDiagnosticCodes.has(code) ? '（' + code + '）' : '');
    }
    function questionDrafts() {
      try {
        const saved = JSON.parse(sessionStorage.getItem(questionDraftKey));
        const records = Array.isArray(saved) ? saved.slice(-8) : [saved];
        return records.filter(item => typeof item?.key === 'string' && Array.isArray(item.entries));
      } catch { return []; }
    }
    function clearQuestionDraft(key) {
      try {
        const keep = key ? questionDrafts().filter(item => item.key !== key) : [];
        if (keep.length) sessionStorage.setItem(questionDraftKey, JSON.stringify(keep));
        else sessionStorage.removeItem(questionDraftKey);
      } catch {}
    }
    function saveQuestionDraft() {
      if (!shared.codexDesktop(shared.profileFor(shared.current)) || shared.questionTarget?.id !== shared.current) return;
      const entries = questionInputs.filter(field => !field.question.isSecret).map(({ question, choices, custom }) => ({
        id: question.id, question: question.question, selected: choices.filter(input => input.checked).map(input => input.value), custom: custom?.value || ''
      })).filter(entry => entry.custom || entry.selected.length);
      const draft = { key: shared.questionKey(shared.questionTarget), profile: shared.current, instance: shared.questionTarget.instanceId,
        turn: shared.questionTarget.request.turnId, page: questionInputs[questionPage]?.question.id, entries };
      const pending = shared.sessions.get(shared.current)?.palRequest;
      if (pending?.action === 'answer' && pending.questionRequestId === shared.questionTarget.request.requestId && ['submitting', 'queued', 'unknown'].includes(pending.state)) { draft.pendingId = pending.requestId; draft.questionRequestId = pending.questionRequestId; }
      const keep = questionDrafts().filter(item => item.key !== draft.key).slice(-7);
      try { sessionStorage.setItem(questionDraftKey, JSON.stringify([...keep, draft])); } catch {}
    }
    function questionValues({ choices, custom }) {
      const text = custom?.value?.trim();
      return text ? [text] : choices.filter(input => input.checked).map(input => input.value);
    }
    function forgetQuestionSubmission(session, requestId) {
      const entries = questionDrafts(), pending = entries.find(item => item.profile === session.profileId && item.instance === session.instanceId && item.pendingId === requestId);
      if (!pending) return;
      delete pending.pendingId;
      try { sessionStorage.setItem(questionDraftKey, JSON.stringify(entries)); } catch {}
    }
    function answerWasRejected(operation, receipt) {
      return receipt?.requestId === operation.requestId && (!receipt.questionRequestId || receipt.questionRequestId === operation.questionRequestId) &&
        (receipt.action === 'answer' && receipt.state === 'rejected' ||
         receipt.action === 'acknowledge' && receipt.state === 'confirmed' && receipt.code === 'QUESTION_NOT_SUBMITTED');
    }
    function rejectQuestionAnswer(session, operation, receipt) {
      if (session.palRequest !== operation || operation.state === 'confirmed' || !answerWasRejected(operation, receipt)) return;
      clearTimeout(operation.receiptTimer); operation.receiptTimer = null;
      operation.state = 'rejected'; session.actionBusy = false; session.controlConnectionUnknown = false; session.codexRecovery = null;
      forgetQuestionSubmission(session, operation.requestId);
      if (shared.questionUnknown?.requestId === operation.requestId) shared.questionUnknown = null;
      const key = shared.questionKey({ id: session.profileId, instanceId: session.instanceId, request: { requestId: operation.questionRequestId } });
      questionErrors.set(key, answerRefusalMessage(receipt.code));
    }
    function restoreQuestionSubmission(session) {
      if (session.palRequest || !shared.codexDesktop(shared.profileFor(session.profileId))) return;
      const saved = questionDrafts().findLast(entry => entry.profile === session.profileId && entry.instance === session.instanceId &&
        /^[A-Za-z0-9_-]{8,80}$/.test(entry.pendingId || '') && typeof entry.questionRequestId === 'string' &&
        entry.key === shared.questionKey({ id: session.profileId, instanceId: session.instanceId, request: { requestId: entry.questionRequestId } }));
      if (!saved) return;
      shared.bridge.restorePendingAnswer(session.profileId, saved.pendingId);
      session.palRequest = { action: 'answer', state: 'unknown', requestId: saved.pendingId, questionRequestId: saved.questionRequestId };
      if (answerWasRejected(session.palRequest, session.control?.lastAction)) rejectQuestionAnswer(session, session.palRequest, session.control.lastAction);
      else if (session.control?.lastAction?.state === 'confirmed') settleQuestionAnswer(session.profileId, session.palRequest, session.control.lastAction);
    }
    function followAnswerReceipt(id, operation) {
      const session = shared.sessions.get(id);
      if (!shared.codexDesktop(shared.profileFor(id)) || session?.palRequest !== operation || operation.receiptTimer || operation.readingReceipt) return;
      const instanceId = session.instanceId, conversationId = session.conversationId;
      const active = () => shared.current === id && shared.bridge?.instanceId === instanceId && shared.sessions.get(id) === session &&
        session.conversationId === conversationId && session.palRequest === operation && ['submitting', 'queued', 'unknown'].includes(operation.state) &&
        shared.foreground() && shared.gatewayExitState === 'idle' && !shared.networkDisconnected;
      if (!active()) return;
      operation.receiptTimer = setTimeout(async () => {
        operation.receiptTimer = null;
        if (!active()) return;
        operation.readingReceipt = true;
        try {
          const revision = session.stateRevision;
          const state = await shared.bridge.history(id, session.cursor, shared.bridge.historyPagination ? { limit: 1 } : undefined, { observeState: false });
          if (!active() || state.instanceId !== instanceId || ['id', 'profileId', 'sourceId'].some(key => state[key] !== undefined && state[key] !== id) || shared.conversationChanged(id, state)) return;
          const receipt = state.control?.lastAction;
          shared.bridge.rememberAnswerReceipt(id, state);
          if (answerWasRejected(operation, receipt)) {
            if (revision === session.stateRevision) shared.applyProfileState(id, state, { fromHistory: true });
            rejectQuestionAnswer(session, operation, receipt);
            shared.renderControls(); void refreshQuestions();
          } else if (receipt?.action === 'answer' && receipt.requestId === operation.requestId &&
              (!receipt.questionRequestId || receipt.questionRequestId === operation.questionRequestId)) {
            if (receipt.state === 'confirmed' && ['CODEX_QUESTION_ANSWERED', 'QUESTION_FOLLOWUP_DELIVERED', 'QUESTION_CANCELLED', 'QUESTION_RESOLVED'].includes(receipt.code)) {
              if (revision === session.stateRevision) shared.applyProfileState(id, state, { fromHistory: true });
              settleQuestionAnswer(id, operation, receipt); shared.renderControls(); void refreshQuestions();
            } else if (receipt.state === 'queued' && operation.state === 'submitting') {
              operation.state = 'queued'; renderQuestionControls();
            }
          } else if (operation.state === 'unknown' && revision === session.stateRevision && state.control?.state === 'ready') {
            shared.applyProfileState(id, state, { fromHistory: true }); shared.bridge.rememberDirectRead(id, state);
            shared.renderControls();
          }
        } catch (error) { shared.handleDeviceAuth(error); }
        finally {
          operation.readingReceipt = false;
          operation.receiptDelay = Math.min((operation.receiptDelay || 1500) * 2, 10000);
          if (active()) { renderQuestionControls(); followAnswerReceipt(id, operation); }
        }
      }, operation.receiptDelay || 1500);
    }
    function showQuestionPage(index) {
      if (!questionNavigation) return;
      questionPage = index;
      questionInputs.forEach(({ group }, i) => { group.hidden = i !== index; });
      questionNavigation.back.disabled = index === 0;
      questionNavigation.progress.textContent = '第 ' + (index + 1) + ' 题，共 ' + questionInputs.length + ' 题';
      const last = index === questionInputs.length - 1, followup = shared.questionTarget.request.delivery === 'followup';
      shared.$('question-submit').textContent = !last ? '下一题' : followup ? '发送补答到对话' : '提交全部回答';
      shared.$('question-submit').type = last && followup ? 'button' : 'submit';
      shared.$('question-panel').scrollTop = 0;
      renderQuestionControls();
    }
    function settleQuestionAnswer(id, operation, receipt) {
      const session = shared.sessions.get(id);
      if (!session || !operation?.questionRequestId || receipt?.requestId !== operation.requestId || receipt.action !== 'answer' || receipt.state !== 'confirmed' ||
          (receipt.questionRequestId && receipt.questionRequestId !== operation.questionRequestId)) return false;
      clearTimeout(operation.receiptTimer); operation.receiptTimer = null;
      const key = shared.questionKey({ id, instanceId: session.instanceId, request: { requestId: operation.questionRequestId } });
      operation.state = 'confirmed'; operation.code = receipt.code;
      clearQuestionDraft(key);
      completedQuestions.add(key); questionErrors.delete(key);
      if (completedQuestions.size > 128) completedQuestions.delete(completedQuestions.values().next().value);
      if (shared.questionUnknown?.id === id && shared.questionUnknown.requestId === operation.requestId) shared.questionUnknown = null;
      if (session.palRequest === operation) { session.actionBusy = false; session.controlConnectionUnknown = false; session.error = ''; }
      if (shared.questionKey(shared.questionTarget) === key) {
        questionSignature = ''; shared.questionTarget = null; shared.$('question-panel').hidden = true;
        if (shared.$('question-reopen')) shared.$('question-reopen').hidden = true;
      }
      if (id === shared.current && !operation.notified) {
        operation.notified = true;
        shared.notify(['QUESTION_CANCELLED', 'QUESTION_RESOLVED'].includes(receipt.code) ? '原问题已结束，可继续操作。' :
          receipt.code === 'QUESTION_STEP_ANSWERED' ? '这一步已提交，请继续回答下一项。' :
          receipt.code === 'QUESTION_FOLLOWUP_DELIVERED' ? '补答已作为聊天消息送达。' : '回答已提交，原任务继续。');
      }
      return true;
    }
    function renderQuestionControls() {
      const target = shared.questionTarget, session = shared.sessions.get(shared.current);
      if (!target || target.id !== shared.current || target.instanceId !== shared.bridge?.instanceId || !session || !shared.$('question-submit')) return;
      const receipt = session.control?.lastAction;
      const pendingAnswer = session.palRequest?.action === 'answer' && ['submitting', 'queued', 'unknown'].includes(session.palRequest.state) ? session.palRequest :
        receipt?.action === 'answer' && ['queued', 'unknown'].includes(receipt.state) && ['pending', 'unknown'].includes(session.control?.state) ? receipt : null;
      const uncertain = shared.questionUnknown?.id === shared.current && shared.questionUnknown.questionRequestId === target.request.requestId || Boolean(pendingAnswer);
      const inFlight = session.actionBusy || session.sending;
      const controlReady = shared.directAvailable(shared.profileFor(shared.current)) && session.capabilities?.answer !== false;
      const followupNote = target.request.delivery === 'followup' ? '原提问回合已结束。补答会作为普通聊天消息发送到这个对话。' : '';
      const issue = target.readError || questionErrors.get(shared.questionKey(target)) || (!target.available || target.request.answerable === false || !controlReady ?
        codexQuestionErrors.get(target.request.errorCode || target.errorCode) || '暂不能提交这张问题卡，请重新同步。' : '');
      shared.$('question-status').textContent = uncertain ? (pendingAnswer || shared.questionUnknown).state === 'submitting' ? (pendingAnswer?.receiptDelay ? '正在等电脑确认。可以先收起问题，回答已保留。' : '正在把回答交给原 AI…') :
        (pendingAnswer || shared.questionUnknown).state === 'queued' ? '回答已提交，正在等待原 AI 确认；可先收起问题，不会重复提交。' : '上次回答结果待核对，已保留输入。请同步并核对后恢复操作。' :
        issue || followupNote ? [followupNote, issue].filter(Boolean).join(' ') : inFlight ? '正在完成当前操作，稍后即可提交此回答。' :
        questionNavigation ? '答完最后一题后可提交全部回答。' : '选择选项或填写回答，回车或点击提交。';
      const sameAnswer = (pendingAnswer?.questionRequestId || shared.questionUnknown?.questionRequestId) === target.request.requestId && uncertain;
      for (const field of questionInputs) if (field.group.disabled !== Boolean(sameAnswer)) field.group.disabled = Boolean(sameAnswer);
      if (questionNavigation) questionNavigation.back.disabled = questionPage === 0 || Boolean(sameAnswer);
      const needsSubmit = !questionNavigation || questionPage === questionInputs.length - 1;
      if (shared.codexDesktop(shared.profileFor(shared.current)) && needsSubmit) {
        const pendingState = (pendingAnswer || shared.questionUnknown)?.state;
        shared.$('question-submit').textContent = sameAnswer ? (pendingState === 'unknown' ? '正在核对提交结果' : '等待电脑确认…') :
          target.request.delivery === 'followup' ? '发送补答到对话' : questionNavigation ? '提交全部回答' : '提交回答';
      }
      shared.$('question-form').setAttribute('aria-busy', String(Boolean(sameAnswer)));
      shared.$('question-submit').disabled = sameAnswer || shared.gatewayExitState !== 'idle' ||
        needsSubmit && (uncertain || inFlight || !target.available || target.request.answerable === false || !controlReady || session.transport !== 'live' || session.syncing);
    }
    function dismissQuestion() {
      if (!shared.questionTarget) return;
      shared.dismissedQuestions.add(shared.questionKey(shared.questionTarget));
      if (shared.dismissedQuestions.size > 128) shared.dismissedQuestions.delete(shared.dismissedQuestions.values().next().value);
      shared.$('question-panel').hidden = true;
      if (shared.$('question-reopen')) { shared.$('question-reopen').hidden = false; shared.$('question-reopen').textContent = '继续回答'; }
    }
    async function refreshQuestions() {
      const id = shared.current, session = shared.sessions.get(id), profile = shared.profileFor(id);
      const readableQuestion = shared.codexDesktop(profile) && !profile.protected && !shared.codexDesktopStopped(profile);
      if (!shared.$('question-panel') || !shared.bridge?.questions || document.hidden || !(readableQuestion || shared.directAvailable(profile)) || !session || session.transport !== 'live' || session.syncing || shared.gatewayExitState !== 'idle') return;
      restoreQuestionSubmission(session);
      if (session.palRequest?.action === 'answer') followAnswerReceipt(id, session.palRequest);
      if (questionLoading) { questionRefreshQueued = true; return; }
      const instanceId = shared.bridge.instanceId, conversationId = session.conversationId, epoch = questionEpoch; questionLoading = true;
      try {
        const result = await shared.bridge.questions(id);
        if (result.stale || id !== shared.current || instanceId !== shared.bridge.instanceId || conversationId !== session.conversationId || epoch !== questionEpoch || session.palRequest?.action === 'answer' && session.palRequest.state === 'submitting') return;
        const receipt = session.control?.lastAction;
        if (shared.questionUnknown?.id === id && shared.questionUnknown.requestId === receipt?.requestId && receipt.action === 'answer' && receipt.state === 'confirmed') {
          completedQuestions.add(shared.questionKey({ id, instanceId, request: { requestId: shared.questionUnknown.questionRequestId } })); shared.questionUnknown = null;
        }
        const activeRequests = result.requests.filter(item => !completedQuestions.has(shared.questionKey({ id, instanceId, request: item })));
        const request = activeRequests.find(item => shared.questionTarget?.id === id && item.requestId === shared.questionTarget.request.requestId) || activeRequests[0] || null;
        if (!request) {
          if (shared.questionTarget?.id === id && session.palRequest?.action === 'answer' && session.palRequest.questionRequestId === shared.questionTarget.request.requestId &&
              ['submitting', 'queued', 'unknown'].includes(session.palRequest.state)) { renderQuestionControls(); return; }
          if (!result.available && shared.questionTarget?.id === id) { shared.questionTarget.available = false; shared.questionTarget.errorCode = result.errorCode; renderQuestionControls(); return; }
          shared.$('question-panel').hidden = true; if (shared.$('question-reopen')) shared.$('question-reopen').hidden = true;
          if (shared.questionTarget?.id === id && !shared.codexDesktop(profile)) clearQuestionDraft(shared.questionKey(shared.questionTarget));
          shared.questionTarget = null; questionSignature = ''; shared.questionUnknown = null; return;
        }
        const signature = JSON.stringify([id, instanceId, request.requestId, request.delivery, request.questions]);
        shared.questionTarget = { id, instanceId, request, available: result.available, errorCode: result.errorCode };
        shared.$('question-panel').hidden = shared.dismissedQuestions.has(shared.questionKey(shared.questionTarget));
        if (shared.$('question-reopen')) { shared.$('question-reopen').hidden = !shared.$('question-panel').hidden; shared.$('question-reopen').textContent = '继续回答'; }
        if (signature !== questionSignature) {
          questionSignature = signature; questionInputs = []; questionPage = 0; questionNavigation = null;
          const fields = [];
          const records = shared.codexDesktop(profile) ? questionDrafts().filter(item => item.profile === id && item.instance === instanceId) : [];
          const saved = records.findLast(item => item.key === shared.questionKey(shared.questionTarget)) ||
            records.findLast(item => request.turnId && item.turn === request.turnId && item.entries.some(entry => request.questions.some(q => q.id === entry.id && q.question === entry.question)));
          // A further async call in the same turn can extend this desktop wizard.
          // Only original question IDs from the newly verified group are restored.
          const sameTurn = request.turnId && saved?.turn === request.turnId && saved.profile === id && saved.instance === instanceId;
          const draft = (saved?.key === shared.questionKey(shared.questionTarget) || sameTurn) && Array.isArray(saved?.entries) ? saved : null;
          if (shared.codexDesktop(profile) && request.questions.length > 1) {
            const nav = shared.make('div', 'question-navigation'), back = shared.make('button', '', '上一题'), progress = shared.make('span', 'question-progress');
            back.type = 'button'; progress.setAttribute('aria-live', 'polite');
            back.addEventListener('click', () => { if (questionPage > 0) { showQuestionPage(questionPage - 1); saveQuestionDraft(); } });
            nav.append(back, progress); fields.push(nav); questionNavigation = { back, progress };
          }
          for (const [index, question] of request.questions.entries()) {
            const group = shared.make('fieldset', 'question-group'); group.append(shared.make('legend', '', question.header ? question.header + ' · ' + question.question : question.question));
            // A terminal question shows one step at a time; its review lists the
            // answers already chosen there and needs only the confirmation.
            const review = request.source === 'screen' && request.phase === 'review';
            if (request.source === 'screen' && request.progress && !review) group.append(shared.make('p', 'question-progress',
              '逐题回答：共 ' + request.progress.total + ' 题，已答 ' + request.progress.answered + ' 题。' +
              (request.finishOnReview ? '提交时会核对并提交全部回答。' : '提交后显示下一步。')));
            if (review) for (const entry of request.review) {
              const row = shared.make('div', 'question-review'); row.append(shared.make('strong', '', entry.question), shared.make('span', '', '→ ' + entry.answer)); group.append(row);
            }
            const choices = [];
            for (const option of question.options) {
              const label = shared.make('label', 'question-option'), input = document.createElement('input');
              input.type = question.multiSelect ? 'checkbox' : 'radio'; input.name = 'question-' + index; input.value = option.label;
              if (review) { input.checked = true; label.hidden = true; }
              const copy = shared.make('span'); copy.append(shared.make('strong', '', option.label)); if (option.description) copy.append(shared.make('small', '', option.description));
              label.append(input, copy); group.append(label); choices.push(input);
            }
            let custom = null;
            if (question.allowCustom) {
              const label = shared.make('label', 'question-custom', question.options.length ? '或填写自己的回答' : '你的回答');
              custom = document.createElement(question.isSecret ? 'input' : 'textarea');
              if (question.isSecret) custom.type = 'password'; else custom.rows = 2;
              custom.maxLength = 4000; custom.autocomplete = 'off'; custom.setAttribute('enterkeyhint', 'send'); label.append(custom); group.append(label);
              for (const choice of choices) choice.addEventListener('change', () => { if (choice.checked) custom.value = ''; questionErrors.delete(shared.questionKey(shared.questionTarget)); });
              // A Codex answer may span lines (Shift+Enter); a Claude terminal answer is one line.
              const multiline = shared.codexDesktop(profile) && !question.isSecret;
              let lineBreak = false;
              custom.addEventListener('input', event => {
                if (custom.value.trim()) for (const choice of choices) choice.checked = false;
                questionErrors.delete(shared.questionKey(shared.questionTarget));
                const kept = lineBreak; lineBreak = false;
                if (!kept && !group.hidden && !composing && !event.isComposing && ['insertLineBreak', 'insertParagraph'].includes(event.inputType)) {
                  shared.removeInsertedLineBreak(custom); void submitQuestion(event);
                }
              });
              let composing = false;
              custom.addEventListener('compositionstart', () => { composing = true; });
              custom.addEventListener('compositionend', () => { composing = false; });
              const submitOnEnter = event => {
                if (group.hidden || event.repeat || composing || event.isComposing || event.keyCode === 229 || event.cancelable === false) return;
                event.preventDefault(); void submitQuestion(event);
              };
              custom.addEventListener('keydown', event => {
                lineBreak = multiline && event.key === 'Enter' && event.shiftKey === true;
                if (event.key === 'Enter' && !lineBreak) submitOnEnter(event);
              });
              custom.addEventListener('beforeinput', event => { if (['insertLineBreak', 'insertParagraph'].includes(event.inputType) && !lineBreak) submitOnEnter(event); });
            }
            const restored = !question.isSecret && draft?.entries.find(entry => entry?.id === question.id && entry.question === question.question);
            if (restored) {
              if (custom && typeof restored.custom === 'string') custom.value = restored.custom.slice(0, 4000);
              if (!custom?.value && Array.isArray(restored.selected)) for (const choice of choices) choice.checked = restored.selected.includes(choice.value);
            }
            for (const choice of choices) choice.addEventListener('change', saveQuestionDraft);
            if (custom) custom.addEventListener('input', saveQuestionDraft);
            questionInputs.push({ question, choices, custom, group }); fields.push(group);
          }
          shared.$('question-fields').replaceChildren(...fields);
          shared.$('question-submit').type = request.delivery === 'followup' ? 'button' : 'submit';
          shared.$('question-submit').textContent = request.delivery === 'followup' ? '发送补答到对话' : request.source !== 'screen' ? '提交回答' : request.phase === 'review' ? '确认提交全部回答' : request.finishOnReview ? '提交全部回答' : request.progress ? '提交并继续' : '提交回答';
          if (questionNavigation) showQuestionPage(Math.max(0, request.questions.findIndex(item => item.id === draft?.page)));
        }
        if (shared.questionUnknown?.id === id && shared.questionUnknown.requestId === receipt?.requestId && ['answer', 'acknowledge'].includes(receipt.action) && receipt.state === 'confirmed') shared.questionUnknown = null;
        renderQuestionControls();
      } catch (error) {
        if (shared.handleDeviceAuth(error) || id !== shared.current) return;
        if (shared.questionTarget?.id === id) { shared.questionTarget.available = false; shared.questionTarget.readError = error.message; renderQuestionControls(); }
      } finally {
        questionLoading = false;
        if (questionRefreshQueued) { questionRefreshQueued = false; void refreshQuestions(); }
      }
    }
    async function submitQuestion(event, explicitFollowup = false) {
      event.preventDefault();
      const target = shared.questionTarget, session = shared.sessions.get(shared.current);
      if (!target || target.id !== shared.current || target.instanceId !== shared.bridge?.instanceId || !session || shared.$('question-submit').disabled) return;
      if (questionNavigation && questionPage < questionInputs.length - 1) {
        if (target.available && shared.directAvailable(shared.profileFor(shared.current)) && !questionValues(questionInputs[questionPage]).length) { shared.$('question-status').textContent = '请先回答这道题。'; return; }
        showQuestionPage(questionPage + 1); saveQuestionDraft(); return;
      }
      if (session.actionBusy || session.sending) return;
      if (target.request.delivery === 'followup' && !explicitFollowup) { shared.$('question-status').textContent = '请点击“发送补答到对话”确认发送这条聊天消息。'; return; }
      const answers = Object.create(null);
      for (const [index, field] of questionInputs.entries()) {
        const { question } = field, values = questionValues(field);
        if (!values.length) { if (questionNavigation) showQuestionPage(index); shared.$('question-status').textContent = '请先回答这道题。'; return; }
        answers[question.id] = values;
      }
      const requestId = crypto.randomUUID(), conversationId = session.conversationId, version = ++session.palVersion, revision = session.stateRevision, key = shared.questionKey(target);
      const operation = { action: 'answer', requestId, questionRequestId: target.request.requestId, state: 'submitting' };
      const valid = () => target.instanceId === shared.bridge.instanceId && target.instanceId === session.instanceId && shared.sessions.get(target.id) === session && conversationId === session.conversationId && version === session.palVersion;
      questionEpoch++; questionErrors.delete(key); session.actionBusy = true;
      session.palRequest = operation; session.codexRecovery = null;
      saveQuestionDraft(); followAnswerReceipt(target.id, operation);
      shared.$('question-submit').disabled = true; shared.$('question-status').textContent = '正在把回答交给原 AI…'; shared.renderControls();
      try {
        const result = await shared.bridge.answer(target.id, { requestId, questionRequestId: target.request.requestId, answers,
          ...(target.request.delivery === 'followup' ? { delivery: 'followup' } : {}) });
        if (!valid()) return;
        if (['confirmed', 'rejected'].includes(operation.state)) return;
        if (session.stateRevision === revision) shared.applyProfileState(target.id, result);
        if (['confirmed', 'rejected'].includes(operation.state)) return;
        if (result.applied === false && result.acknowledged !== true) {
          operation.state = 'queued'; shared.questionUnknown = { id: target.id, questionRequestId: target.request.requestId, requestId, state: 'queued' };
        } else {
          const receipt = result.answerReceipt || result.control?.lastAction;
          settleQuestionAnswer(target.id, operation, receipt?.requestId === requestId ? receipt :
            { requestId, action: 'answer', state: 'confirmed', code: result.code });
        }
      } catch (error) {
        if (shared.handleDeviceAuth(error) || !valid() || ['confirmed', 'rejected'].includes(operation.state)) return;
        const codex = shared.codexDesktop(shared.profileFor(target.id));
        const uncertain = error.uncertain || (codex && !error.notSubmitted && /UNKNOWN|TIMEOUT|INDETERMINATE|PARTIAL/.test(error.code || ''));
        const reason = !codex ? error.message : uncertain ? '回答结果尚未确认，正在核对原提交。' :
          error.notSubmitted || shared.answerRefusalReasons.has(error.code) || answerDiagnosticCodes.has(error.code) || error.code === 'QUESTION_NOT_SUBMITTED'
            ? answerRefusalMessage(error.code) : error.message;
        operation.state = uncertain ? 'unknown' : 'rejected'; questionErrors.set(key, reason);
        if (!uncertain) forgetQuestionSubmission(session, requestId);
        if (uncertain) { shared.questionUnknown = { id: target.id, questionRequestId: target.request.requestId, requestId, state: 'unknown' }; session.controlConnectionUnknown = true; }
        if (target.id === shared.current) { saveQuestionDraft(); shared.$('question-status').textContent = reason; }
      } finally {
        if (valid()) session.actionBusy = false;
        questionEpoch++;
        if (valid() && target.id === shared.current && operation.state === 'unknown') { shared.closeConnection(); void shared.syncAndStream(target.id, ++shared.generation); }
        shared.renderControls(); void refreshQuestions();
      }
    }
    return { clearQuestionDraft, forgetQuestionSubmission, answerWasRejected, rejectQuestionAnswer, settleQuestionAnswer, renderQuestionControls, dismissQuestion, refreshQuestions, submitQuestion };
  } });
})(globalThis);
