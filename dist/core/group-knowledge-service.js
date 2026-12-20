import { truncate } from "./util.js";
export class GroupKnowledgeService {
    options;
    constructor(options) {
        this.options = options;
    }
    async refreshAll() {
        const allTasks = await this.options.tasks.list();
        for (const group of this.options.config.platforms.feishu.groups) {
            const existing = this.options.groupKnowledge.get(group.chatId);
            const tasks = allTasks
                .filter((task) => task.chatId === group.chatId)
                .slice(-10)
                .map((task) => truncate(task.title, 80));
            const project = group.project;
            const dependsOn = [
                ...(project?.core ?? []),
                ...(project?.reference ?? []),
                ...(project?.secondary ?? []),
            ].map((value) => value.split("/").filter(Boolean).pop() ?? value);
            const name = group.name ?? group.chatId;
            const product = existing?.product ?? "";
            const explicit = group.responsibility;
            const features = explicit?.owns?.length
                ? explicit.owns
                : (existing?.features ?? []);
            const dependencies = explicit?.dependsOn?.length ? explicit.dependsOn : dependsOn;
            const terms = { ...(existing?.terms ?? {}) };
            const summary = explicit?.summary || existing?.summary || `[待识别] ${name}`;
            const excludes = explicit?.excludes ?? existing?.excludes ?? [];
            const ownerDirection = group.ownerFocus?.summary || existing?.ownerDirection || "";
            const ownerKeywords = (group.ownerFocus?.keywords ?? []).length > 0
                ? [...new Set(group.ownerFocus.keywords)]
                : (existing?.ownerKeywords ?? []);
            const initialDirection = existing?.initialDirection ||
                product ||
                (summary.startsWith("[待识别]") ? "" : summary) ||
                name;
            let currentDirection = existing?.currentDirection || initialDirection;
            let directionHistory = [...(existing?.directionHistory ?? [])];
            let auxiliaryDirections = [...(existing?.auxiliaryDirections ?? [])];
            if (explicit?.summary && explicit.summary !== currentDirection) {
                if (currentDirection) {
                    directionHistory.push({
                        direction: currentDirection,
                        at: Date.now(),
                        reason: "owner_direction_change",
                    });
                    if (!auxiliaryDirections.includes(currentDirection)) {
                        auxiliaryDirections.push(currentDirection);
                    }
                }
                currentDirection = explicit.summary;
            }
            const semanticChanged = Boolean(existing &&
                (existing.product !== product ||
                    existing.summary !== summary ||
                    existing.initialDirection !== initialDirection ||
                    existing.currentDirection !== currentDirection ||
                    existing.ownerDirection !== ownerDirection ||
                    JSON.stringify(existing.ownerKeywords) !== JSON.stringify(ownerKeywords) ||
                    JSON.stringify(existing.features) !== JSON.stringify(features) ||
                    JSON.stringify(existing.dependsOn) !== JSON.stringify([...new Set(dependencies)]) ||
                    JSON.stringify(existing.excludes) !== JSON.stringify(excludes) ||
                    JSON.stringify(existing.terms) !== JSON.stringify(terms)));
            const profile = {
                chatId: group.chatId,
                name,
                product,
                summary,
                initialDirection,
                currentDirection,
                directionHistory,
                auxiliaryDirections,
                features,
                tasks: [...new Set([...(existing?.tasks ?? []), ...tasks])].slice(-20),
                dependsOn: [...new Set(dependencies)],
                excludes,
                terms,
                ownerDirection,
                ownerKeywords,
                sessionEpoch: existing?.sessionEpoch ?? 1,
                source: explicit ? "owner" : "inferred",
                confidence: explicit ? 1 : features.length > 0 ? 0.6 : 0.3,
                updatedAt: Date.now(),
            };
            if (!existing ||
                semanticChanged ||
                JSON.stringify(existing.tasks) !== JSON.stringify(profile.tasks)) {
                await this.options.groupKnowledge.set(profile);
                this.options.logger.info("group profile refreshed", {
                    chatId: group.chatId,
                    product,
                    sessionEpoch: profile.sessionEpoch,
                    confidence: profile.confidence,
                });
            }
        }
    }
}
//# sourceMappingURL=group-knowledge-service.js.map