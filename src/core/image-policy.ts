export interface ImageDecision {
  attach: boolean;
  reason: "ocr_missing_or_weak" | "visual_question" | "ocr_sufficient";
  ocrChars: number;
  ocrUsefulChars: number;
}

const VISUAL_QUESTION =
  /(颜色|配色|布局|排版|箭头|曲线|图表|坐标|界面|按钮|弹窗|图标|红框|红圈|高亮|圈注|标注|连线|框选|画面|照片|样式|长什么样|视觉|图中|图里|图上|这张图|看下图|看图)/;
const IMAGE_PLACEHOLDER = /^\s*(?:\[图片[^\]]*\]|\[Image[^\]]*\])\s*$/i;

function usefulChars(text: string): number {
  return (text.match(/[\p{L}\p{N}]/gu) ?? []).length;
}

export function decideImageAttachment(text: string, ocrText?: string): ImageDecision {
  const ocrChars = (ocrText ?? "").trim().length;
  const ocrUsefulChars = usefulChars(ocrText ?? "");
  if (ocrChars < 24 || ocrUsefulChars < 12) {
    return { attach: true, reason: "ocr_missing_or_weak", ocrChars, ocrUsefulChars };
  }
  if (IMAGE_PLACEHOLDER.test(text) || VISUAL_QUESTION.test(text)) {
    return { attach: true, reason: "visual_question", ocrChars, ocrUsefulChars };
  }
  return { attach: false, reason: "ocr_sufficient", ocrChars, ocrUsefulChars };
}

export function stripEmbeddedOcr(text: string): string {
  return text.replace(/\n\n\[图片 OCR[^\n]*\][\s\S]*$/u, "").trim();
}
