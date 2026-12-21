export class HybridFeishuAdapter {
    adapter;
    events;
    platform = "feishu";
    constructor(adapter, events) {
        this.adapter = adapter;
        this.events = events;
    }
    capabilities() {
        return this.adapter.capabilities();
    }
    async start(handlers) {
        await this.adapter.start(handlers);
        await this.events.start(handlers);
    }
    async stop() {
        await this.events.stop();
        await this.adapter.stop();
    }
    healthCheck() {
        return this.adapter.healthCheck();
    }
    listMessages(input) {
        return this.adapter.listMessages(input);
    }
    listGroups() {
        return this.adapter.listGroups();
    }
    fetchMessage(messageId) {
        return this.adapter.fetchMessage(messageId);
    }
    fetchUserName(openId) {
        return this.adapter.fetchUserName(openId);
    }
    forwardMessage(messageId, target) {
        return this.adapter.forwardMessage(messageId, target);
    }
    send(target, message) {
        return this.adapter.send(target, message);
    }
    updateMessage(messageId, message) {
        return this.adapter.updateMessage(messageId, message);
    }
    reply(target, message) {
        return this.adapter.reply(target, message);
    }
    renderApproval(view) {
        return this.adapter.renderApproval(view);
    }
    renderPermissionRequest(view) {
        return this.adapter.renderPermissionRequest(view);
    }
    renderNotification(view) {
        return this.adapter.renderNotification(view);
    }
    renderReplyManagement(view) {
        return this.adapter.renderReplyManagement(view);
    }
    renderCancelConfirm(input) {
        return this.adapter.renderCancelConfirm(input);
    }
    recallMessage(chatId, messageId) {
        return this.adapter.recallMessage(chatId, messageId);
    }
    fetchDocumentText(url) {
        return this.adapter.fetchDocumentText(url);
    }
    inspectOnlineDocument(url) {
        return this.adapter.inspectOnlineDocument(url);
    }
    readOnlineSheet(url, sheet, range, forWrite = false) {
        return this.adapter.readOnlineSheet(url, sheet, range, forWrite);
    }
    writeOnlineSheet(url, sheet, range, values, expected) {
        return this.adapter.writeOnlineSheet(url, sheet, range, values, expected);
    }
    appendOnlineSheetRows(url, sheet, values) {
        return this.adapter.appendOnlineSheetRows(url, sheet, values);
    }
    fetchResource(messageId, key, kind) {
        return this.adapter.fetchResource(messageId, key, kind);
    }
    acknowledge(messageId, emojiType) {
        return this.adapter.acknowledge(messageId, emojiType);
    }
    verifyActor(actor) {
        return this.adapter.verifyActor(actor);
    }
    getBotOpenId() {
        return this.adapter.getBotOpenId();
    }
    getBotName() {
        return this.adapter.getBotName();
    }
}
//# sourceMappingURL=hybrid.js.map