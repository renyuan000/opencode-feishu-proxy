const PRIVACY_PATTERNS = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/,
    /(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\s*[:=：]\s*\S+/i,
    /\bBearer\s+[A-Za-z0-9._-]{10,}/i,
    /(?:^|[^\w])(?:ou_[a-fA-F0-9]{16,}|oc_[a-fA-F0-9]{16,})(?:$|[^\w])/,
    /(?:\/root\/\.ssh|\.ssh\/id_rsa|auth\.json|\.git-credentials)/i,
];
const RUDE_PATTERNS = [
    /傻[逼比屌]|煞笔|脑残|脑瘫|智障|蠢货|蠢猪|白痴|神经病|废物|去死|滚蛋|滚开|闭嘴|你行你上|关你屁事|别废话/i,
    /你(?:自己|们)?(?:真|太|好|怎么这么)?(?:蠢|笨|傻|贱)/,
    /\b(?:fuck|shit|idiot|moron|stupid|dumb)\b/i,
];
export function checkDirectReplySafety(text) {
    const value = text.trim();
    const reasons = [];
    if (PRIVACY_PATTERNS.some((pattern) => pattern.test(value)))
        reasons.push("privacy");
    if (RUDE_PATTERNS.some((pattern) => pattern.test(value)))
        reasons.push("rudeness");
    return { ok: reasons.length === 0, reasons };
}
//# sourceMappingURL=direct-reply-guard.js.map