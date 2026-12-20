import { truncate } from "../../core/util.js";
function buttonState(resolved, base) {
    if (!resolved)
        return base;
    return {
        ...base,
        type: "default",
        disabled: true,
        value: {},
    };
}
function resolutionLine(view) {
    if (!view.resolution)
        return "";
    const label = view.resolution === "approved"
        ? "已批准"
        : view.resolution === "rejected"
            ? view.mode === "reply"
                ? "已忽略"
                : "已拒绝"
            : view.resolution === "self"
                ? "已标记我自己回"
                : view.resolution === "revised"
                    ? "已请求修改"
                    : "已过期";
    return `\n**处理结果**：${label}${view.resolutionNote ? `（${view.resolutionNote}）` : ""}`;
}
function renderNotificationHeaderMeta(meta) {
    const left = meta?.left?.trim();
    const right = meta?.right?.trim();
    if (!left && !right)
        return undefined;
    const columns = [];
    if (right) {
        columns.push(left
            ? {
                tag: "column",
                width: "weighted",
                weight: 1,
                vertical_align: "center",
                elements: [{ tag: "div", text: { tag: "lark_md", content: left } }],
            }
            : {
                tag: "column",
                width: "weighted",
                weight: 1,
                vertical_align: "center",
                elements: [{ tag: "div", text: { tag: "lark_md", content: " " } }],
            });
        columns.push({
            tag: "column",
            width: "auto",
            vertical_align: "center",
            elements: [{ tag: "div", text: { tag: "lark_md", content: right } }],
        });
    }
    else if (left) {
        columns.push({
            tag: "column",
            width: "auto",
            vertical_align: "center",
            elements: [{ tag: "div", text: { tag: "lark_md", content: left } }],
        });
    }
    return {
        tag: "column_set",
        flex_mode: columns.length > 1 ? "stretch" : "none",
        horizontal_spacing: "default",
        columns,
    };
}
function notificationActionElement(actions) {
    return {
        tag: "action",
        actions: actions.map((item) => ({
            tag: "button",
            text: { tag: "plain_text", content: item.label },
            type: item.type ?? "default",
            value: {
                a: item.action,
                ...(item.taskId ? { t: item.taskId } : {}),
                ...(item.planHash ? { h: item.planHash } : {}),
                ...(item.replyId ? { r: item.replyId } : {}),
                ...(item.model ? { m: item.model } : {}),
                ...(item.choice ? { q: item.choice } : {}),
            },
        })),
    };
}
export function renderNotificationCard(view) {
    const elements = [];
    const headerMeta = renderNotificationHeaderMeta(view.headerMeta);
    if (headerMeta)
        elements.push(headerMeta);
    if (view.subtitle) {
        elements.push({ tag: "div", text: { tag: "lark_md", content: view.subtitle } });
    }
    if (headerMeta || view.subtitle)
        elements.push({ tag: "hr" });
    view.sections.forEach((section, index) => {
        if (index > 0)
            elements.push({ tag: "hr" });
        const lines = [`**${section.title}**${section.meta ? ` · ${section.meta}` : ""}`];
        if (section.quote)
            lines.push(`> ${section.quote}`);
        if (section.body)
            lines.push(section.body);
        if (section.detail)
            lines.push(`<font color='grey'>${section.detail}</font>`);
        if (section.link)
            lines.push(`[${section.link.label}](${section.link.url})`);
        elements.push({ tag: "div", text: { tag: "lark_md", content: lines.join("\n") } });
        if (section.actions?.length)
            elements.push(notificationActionElement(section.actions));
    });
    if (view.footer) {
        elements.push({ tag: "div", text: { tag: "lark_md", content: view.footer } });
    }
    if (view.link) {
        elements.push({
            tag: "div",
            text: { tag: "lark_md", content: `[${view.link.label}](${view.link.url})` },
        });
    }
    if (view.actions?.length)
        elements.push(notificationActionElement(view.actions));
    return {
        kind: "card",
        card: {
            config: { wide_screen_mode: true, update_multi: true },
            header: {
                template: view.headerTemplate ?? "blue",
                title: { tag: "plain_text", content: view.title },
            },
            elements,
        },
    };
}
export function renderApprovalCard(view) {
    const resolved = Boolean(view.resolution);
    if (view.mode === "reply") {
        const hasDraft = Boolean(view.draft?.trim());
        const analyzing = Boolean(view.analyzing);
        const actions = analyzing
            ? []
            : resolved && view.resolution === "approved" && view.replyId
                ? [
                    {
                        tag: "button",
                        text: { tag: "plain_text", content: "撤销" },
                        type: "danger",
                        value: { a: "reply_undo", t: view.taskId, r: view.replyId },
                    },
                    {
                        tag: "button",
                        text: { tag: "plain_text", content: "完成" },
                        type: "primary",
                        value: { a: "reply_done", t: view.taskId },
                    },
                ]
                : [
                    buttonState(resolved || !hasDraft, {
                        tag: "button",
                        text: { tag: "plain_text", content: "代答" },
                        type: "primary",
                        value: { a: "approve", t: view.taskId, h: view.planHash },
                    }),
                    buttonState(resolved, {
                        tag: "button",
                        text: { tag: "plain_text", content: "忽略" },
                        type: "default",
                        value: { a: "reject", t: view.taskId, h: view.planHash },
                    }),
                    buttonState(resolved, {
                        tag: "button",
                        text: { tag: "plain_text", content: "我自己回" },
                        type: "default",
                        value: { a: "self", t: view.taskId, h: view.planHash },
                    }),
                    {
                        tag: "button",
                        text: { tag: "plain_text", content: "查看回复" },
                        type: "default",
                        value: { a: "reply_manage", t: "__manage__" },
                    },
                    ...(resolved
                        ? [
                            {
                                tag: "button",
                                text: { tag: "plain_text", content: "关闭" },
                                type: "default",
                                value: { a: "card_dismiss", t: view.taskId },
                            },
                        ]
                        : []),
                ];
        return {
            kind: "card",
            card: {
                config: { wide_screen_mode: true, update_multi: true },
                header: {
                    template: view.updated && !resolved ? "orange" : "blue",
                    title: {
                        tag: "plain_text",
                        content: analyzing
                            ? `正在分析${view.chatLabel ? ` · ${view.chatLabel}` : ""}`
                            : resolved
                                ? view.resolution === "approved"
                                    ? "已经代答"
                                    : "已处理：代答审批"
                                : `${view.updated ? "有新消息：" : ""}需要你确认：是否代答${view.chatLabel ? ` · ${view.chatLabel}` : ""}`,
                    },
                },
                elements: [
                    {
                        tag: "div",
                        text: {
                            tag: "lark_md",
                            content: [
                                `**来源**：${view.summary}`,
                                ...(view.sourceTime ? [`**原消息时间**：${view.sourceTime}`] : []),
                                ...(view.sourceLink
                                    ? [`**原消息**：[${view.sourceLink.label}](${view.sourceLink.url})`]
                                    : []),
                                ...(analyzing
                                    ? [
                                        "**状态**：正在分析中…",
                                        "**拟代答**：",
                                        hasDraft
                                            ? `> ${view.draft}`
                                            : view.progressText ?? "正在整理上下文，稍后原地更新拟代答内容。",
                                    ]
                                    : hasDraft
                                        ? ["**代答内容**：", `> ${view.draft}`]
                                        : ["**代答内容**：（草稿生成失败，暂无内容）"]),
                                `**方式**：${view.title}`,
                            ].join("\n") + (analyzing ? "" : resolutionLine(view)),
                        },
                    },
                    ...(actions.length > 0 ? [{ tag: "action", actions }] : []),
                    ...(!analyzing && !resolved
                        ? [
                            {
                                tag: "form",
                                name: "reply_edit_form",
                                elements: [
                                    {
                                        tag: "input",
                                        name: "draft",
                                        placeholder: { tag: "plain_text", content: "可直接修改代答内容" },
                                        default_value: view.draft ?? "",
                                        max_length: 1000,
                                    },
                                    {
                                        tag: "button",
                                        name: "save_draft",
                                        text: { tag: "plain_text", content: "保存草稿" },
                                        type: "default",
                                        action_type: "form_submit",
                                        value: { a: "reply_edit_save", t: view.taskId, h: view.planHash },
                                    },
                                ],
                            },
                        ]
                        : []),
                ],
            },
        };
    }
    const lines = [
        `**来源**：${view.summary}`,
        ...(view.chatLabel ? [`**群**：${view.chatLabel}`] : []),
        ...(view.sourceTime ? [`**原消息时间**：${view.sourceTime}`] : []),
        ...(view.sourceLink
            ? [`**原消息**：[${view.sourceLink.label}](${view.sourceLink.url})`]
            : []),
        `**目标**：${view.title}`,
        ...(view.scope?.length ? [`**范围**：${truncate(view.scope.join("；"), 400)}`] : []),
        ...(view.files?.length ? [`**计划文件**：${truncate(view.files.join("；"), 400)}`] : []),
        ...(view.plan?.length ? [`**执行计划**：${truncate(view.plan.join("；"), 800)}`] : []),
        `**仓库**：${view.repo}`,
        `**分支**：${view.baseBranch} → ${view.targetBranch}`,
        `**命令**：${view.commands.length > 0 ? view.commands.join("；") : "（无）"}`,
        `**风险**：${view.risks.length > 0 ? view.risks.join("；") : "（无）"}`,
        `**验收**：${view.acceptanceCriteria.length > 0 ? view.acceptanceCriteria.join("；") : "（未定义）"}`,
        `**计划哈希**：${view.planHash.slice(0, 8)}`,
    ];
    if (view.openQuestions.length > 0) {
        lines.push(`**待确认**：${view.openQuestions.join("；")}`);
    }
    return {
        kind: "card",
        card: {
            config: { wide_screen_mode: true, update_multi: true },
            header: {
                template: "blue",
                title: {
                    tag: "plain_text",
                    content: resolved ? `已处理：${view.title}` : `任务待批准：${view.title}`,
                },
            },
            elements: [
                { tag: "div", text: { tag: "lark_md", content: lines.join("\n") + resolutionLine(view) } },
                {
                    tag: "action",
                    actions: [
                        buttonState(resolved, {
                            tag: "button",
                            text: { tag: "plain_text", content: "批准开发" },
                            type: "primary",
                            value: { a: "approve", t: view.taskId, h: view.planHash },
                        }),
                        buttonState(resolved, {
                            tag: "button",
                            text: { tag: "plain_text", content: "修改计划" },
                            type: "default",
                            value: { a: "revise", t: view.taskId, h: view.planHash },
                        }),
                        buttonState(resolved, {
                            tag: "button",
                            text: { tag: "plain_text", content: "拒绝" },
                            type: "danger",
                            value: { a: "reject", t: view.taskId, h: view.planHash },
                        }),
                        {
                            tag: "button",
                            text: { tag: "plain_text", content: "查看回复" },
                            type: "default",
                            value: { a: "reply_manage", t: "__manage__" },
                        },
                        ...(resolved
                            ? [
                                {
                                    tag: "button",
                                    text: { tag: "plain_text", content: "关闭" },
                                    type: "default",
                                    value: { a: "card_dismiss", t: view.taskId },
                                },
                            ]
                            : []),
                    ],
                },
            ],
        },
    };
}
export function renderReplyManagementCard(view) {
    const displayLabel = (value, fallback) => {
        if (!value)
            return fallback;
        if (value === "dm" || value.startsWith("user:"))
            return "私聊";
        if (/^ou_/.test(value))
            return "未知成员";
        if (/^oc_/.test(value))
            return "未知群";
        return value;
    };
    const elements = [];
    if (view.notice?.text) {
        const color = view.notice.tone === "error" ? "red" : "green";
        elements.push({
            tag: "div",
            text: {
                tag: "lark_md",
                content: `<font color='${color}'>**${view.notice.text}**</font>`,
            },
        });
        elements.push({ tag: "hr" });
    }
    const groupHeader = (label) => {
        elements.push({
            tag: "div",
            text: { tag: "lark_md", content: `<font color='blue'>**${label}**</font>` },
        });
    };
    const itemText = (lines) => {
        elements.push({
            tag: "div",
            text: { tag: "plain_text", content: lines.join("\n") },
        });
    };
    const itemActions = (actions) => {
        elements.push({ tag: "action", actions });
    };
    const groupLabels = new Map();
    const groupKey = (label) => label || "__unknown__";
    const groupLabel = (label) => {
        const key = groupKey(label);
        const existing = groupLabels.get(key);
        if (existing)
            return existing;
        const next = displayLabel(label, "未知群");
        groupLabels.set(key, next);
        return next;
    };
    const pendingByGroup = new Map();
    for (const item of view.pending) {
        const key = groupKey(item.chatLabel);
        groupLabel(item.chatLabel);
        const group = pendingByGroup.get(key) ?? [];
        group.push(item);
        pendingByGroup.set(key, group);
    }
    const sentByGroup = new Map();
    for (const item of view.sent) {
        const key = groupKey(item.chatLabel);
        groupLabel(item.chatLabel);
        const group = sentByGroup.get(key) ?? [];
        group.push(item);
        sentByGroup.set(key, group);
    }
    const groupKeys = [...new Set([...pendingByGroup.keys(), ...sentByGroup.keys()])];
    if (view.pending.length === 0 && view.sent.length === 0) {
        itemText(["当前没有待审批草稿，也没有可撤回回复。"]);
    }
    if (view.pending.length > 0) {
        elements.push({ tag: "div", text: { tag: "lark_md", content: "**待审批草稿**" } });
        for (const [key, items] of pendingByGroup) {
            groupHeader(groupLabels.get(key) ?? "未知群");
            for (const item of items.slice(0, 5)) {
                const time = new Date(item.createdAt).toLocaleString("zh-CN", { hour12: false });
                itemText([
                    `发送人：${displayLabel(item.senderLabel, "未知成员")}`,
                    `时间：${time}`,
                    `草稿：${item.draft.slice(0, 160)}`,
                    `原消息：${item.excerpt.slice(0, 120)}`,
                ]);
                itemActions([
                    {
                        tag: "button",
                        text: { tag: "plain_text", content: "取消此草稿" },
                        type: "danger",
                        value: { a: "cancel_pending", t: item.taskId, h: item.planHash },
                    },
                    {
                        tag: "button",
                        text: { tag: "plain_text", content: "返回审批" },
                        type: "default",
                        value: { a: "restore_approval", t: item.taskId, h: item.planHash },
                    },
                ]);
            }
        }
    }
    if (view.sent.length > 0) {
        elements.push({
            tag: "div",
            text: { tag: "lark_md", content: "**最近已发送（仅可撤回）**" },
        });
        for (const [key, items] of sentByGroup) {
            groupHeader(groupLabels.get(key) ?? "未知群");
            for (const item of items.slice(0, 8)) {
                const time = new Date(item.sentAt).toLocaleString("zh-CN", { hour12: false });
                itemText([
                    `发送人：${displayLabel(item.senderLabel, "未知成员")}`,
                    `时间：${time}`,
                    `回复：${item.text.slice(0, 160)}`,
                    `原消息：${item.sourceText.slice(0, 120)}`,
                ]);
                itemActions([
                    {
                        tag: "button",
                        text: { tag: "plain_text", content: "撤回此回复" },
                        type: "danger",
                        value: { a: "recall_reply", t: "__manage__", r: item.id },
                    },
                ]);
            }
        }
    }
    elements.push({
        tag: "action",
        actions: [
            {
                tag: "button",
                text: { tag: "plain_text", content: "关闭" },
                type: "default",
                value: { a: "card_dismiss", t: "__notice__" },
            },
        ],
    });
    return {
        kind: "card",
        card: {
            config: { wide_screen_mode: true, update_multi: true },
            header: {
                template: "orange",
                title: {
                    tag: "plain_text",
                    content: groupKeys.length === 0
                        ? "待处理回复"
                        : groupKeys.length === 1
                            ? `待处理回复 · ${groupLabels.get(groupKeys[0]) ?? "未知群"}`
                            : `待处理回复 · ${groupKeys.length} 个群`,
                },
            },
            elements,
        },
    };
}
export function renderCancelConfirmCard(input) {
    return {
        kind: "card",
        card: {
            config: { wide_screen_mode: true, update_multi: true },
            header: {
                template: "red",
                title: { tag: "plain_text", content: "确认取消草稿" },
            },
            elements: [
                {
                    tag: "div",
                    text: {
                        tag: "plain_text",
                        content: [
                            "取消后这条草稿不会发送。",
                            ...(input.draft ? [`草稿：${input.draft.slice(0, 160)}`] : []),
                            `任务：${input.taskId}`,
                        ].join("\n"),
                    },
                },
                {
                    tag: "action",
                    actions: [
                        {
                            tag: "button",
                            text: { tag: "plain_text", content: "确认取消" },
                            type: "danger",
                            value: { a: "cancel_pending_confirm", t: input.taskId, h: input.planHash },
                        },
                        {
                            tag: "button",
                            text: { tag: "plain_text", content: "返回审批" },
                            type: "default",
                            value: { a: "restore_approval", t: input.taskId, h: input.planHash },
                        },
                    ],
                },
            ],
        },
    };
}
export function renderPermissionCard(view) {
    const details = view.metadata ? JSON.stringify(view.metadata).slice(0, 1200) : "无";
    const resolved = Boolean(view.resolution);
    return {
        kind: "card",
        card: {
            config: { wide_screen_mode: true, update_multi: true },
            header: {
                template: view.resolution === "allow" ? "green" : view.resolution === "deny" ? "red" : "orange",
                title: {
                    tag: "plain_text",
                    content: resolved
                        ? view.resolution === "allow"
                            ? "已允许：OpenCode 权限请求"
                            : "已拒绝：OpenCode 权限请求"
                        : "OpenCode 权限请求",
                },
            },
            elements: [
                {
                    tag: "div",
                    text: {
                        tag: "lark_md",
                        content: [
                            `**ID**：${view.requestId}`,
                            `**权限**：${view.permission}`,
                            `**目标**：${view.patterns.join("、") || "unknown"}`,
                            `**详情**：${details}`,
                            resolved ? "已处理" : "可直接回复：允许 / 拒绝（或点击按钮）",
                        ].join("\n"),
                    },
                },
                ...(resolved
                    ? [{
                            tag: "action",
                            actions: [
                                {
                                    tag: "button",
                                    text: { tag: "plain_text", content: "关闭" },
                                    type: "default",
                                    value: { a: "card_dismiss", t: view.requestId },
                                },
                            ],
                        }]
                    : [{
                            tag: "action",
                            actions: [
                                {
                                    tag: "button",
                                    text: { tag: "plain_text", content: "允许" },
                                    type: "primary",
                                    value: { a: "permission_allow", t: view.requestId },
                                },
                                {
                                    tag: "button",
                                    text: { tag: "plain_text", content: "拒绝" },
                                    type: "danger",
                                    value: { a: "permission_deny", t: view.requestId },
                                },
                            ],
                        }]),
            ],
        },
    };
}
export function parseCardAction(raw) {
    const event = raw?.event && typeof raw.event === "object" ? raw.event : raw;
    const messageId = event?.context?.open_message_id ??
        event?.open_message_id ??
        raw?.context?.open_message_id ??
        raw?.open_message_id;
    const chatId = event?.context?.open_chat_id ??
        event?.open_chat_id ??
        raw?.context?.open_chat_id ??
        raw?.open_chat_id;
    const operatorOpenId = event?.operator?.open_id ?? raw?.operator?.open_id;
    const value = event?.action?.value ?? raw?.action?.value;
    if (!operatorOpenId || !value || typeof value !== "object")
        return undefined;
    const taskId = typeof value.t === "string" ? value.t : "";
    const action = typeof value.a === "string" ? value.a : "";
    if (!taskId || !action)
        return undefined;
    const eventId = raw?.event_id ?? raw?.header?.event_id;
    const rawFormValue = event?.action?.form_value ?? raw?.action?.form_value;
    const formValue = rawFormValue && typeof rawFormValue === "object"
        ? Object.fromEntries(Object.entries(rawFormValue)
            .filter(([, item]) => typeof item === "string")
            .map(([key, item]) => [key, item]))
        : undefined;
    return {
        platform: "feishu",
        actionId: typeof eventId === "string" ? eventId : `${taskId}:${action}`,
        taskId,
        ...(typeof value.h === "string" ? { planHash: value.h } : {}),
        ...(typeof value.r === "string" ? { replyId: value.r } : {}),
        ...(typeof value.m === "string" ? { model: value.m } : {}),
        ...(typeof value.q === "string" ? { choice: value.q } : {}),
        ...(formValue && Object.keys(formValue).length > 0 ? { formValue } : {}),
        action,
        ...(chatId ? { chatId } : {}),
        ...(messageId ? { messageId } : {}),
        actor: { platform: "feishu", id: operatorOpenId },
        raw,
    };
}
//# sourceMappingURL=cards.js.map