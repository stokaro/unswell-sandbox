import type { ReviewLocation, Report, Span } from "./protocol.ts";

export interface Prompt {
  id: string;
  section: "Wording" | "Style markers";
  location: ReviewLocation;
  sentence?: Span;
  message: string;
}

/** The engine owns every range. Keep advisory prompts separate from fixes and findings. */
export function prompts(report: Report): Prompt[] {
  const result: Prompt[] = [];
  report.aiSounding?.wordingHighlights?.forEach(({ phrase, sentence, message }, i) => {
    result.push({ id: `wording-${i}`, section: "Wording", location: phrase, sentence, message });
  });
  report.styleMarkers?.forEach(({ location, message }, i) => {
    result.push({ id: `style-${i}`, section: "Style markers", location, message });
  });
  return result;
}
