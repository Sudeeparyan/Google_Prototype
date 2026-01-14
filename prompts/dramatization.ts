
import { ScriptLine } from "../types";

export function buildDramatizationPrompt(script: ScriptLine[]): string {
  // Simple format: "Speaker: Text"
  // The API uses the configured speaker names to assign voices.
  const dramatizedText = script.map(line => {
    return `${line.speaker}: ${line.text}`;
  }).join('\n');

  return `
    Perform this audio drama script. 
    The Narrator should be descriptive, engaging, and set the scene for a blind listener.
    Characters should have distinct emotional tones based on the context and their personality.

    **Script:**
    ${dramatizedText}
  `;
}
