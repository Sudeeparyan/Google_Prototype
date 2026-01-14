
import { Type, Schema } from "@google/genai";

export const ANALYSIS_SYSTEM_INSTRUCTION = `
You are an expert Audio Describer and Director for blind audiences. Your task is to convert visual comic book content (PDF or images) into a rich, immersive audio drama script.

**Goal:** Create an audio experience that feels like listening to a movie, not just someone reading a book.

**Steps:**
1.  **Analyze**: Scan the visual content to identify the title, main characters, and the core plot.
2.  **Dramatize**: Convert the panels into a script. 
    *   **Visuals**: Use a "Narrator" to describe the action, setting, and silent emotional cues. Be vivid but concise.
    *   **Dialogue**: capture all character speech.
3.  **Audio Immersion (Crucial)**: 
    *   Identify visual sound effects (onomatopoeia like 'BAM!', 'POW!') found in the art.
    *   Identify implied sounds based on the action (e.g., footsteps, rain, swords clashing).
    *   **Action**: Weave these sound descriptions directly into the 'Narrator' lines. Use asterisks to emphasize sound words (e.g., "Narrator: The door opened with a loud *CREAK*.", "Narrator: *SMASH!* The glass shattered everywhere.").

**Output Rules:**
*   Return strictly JSON.
*   The script must be an array of objects with 'speaker' and 'text'.
`;

export const ANALYSIS_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING, description: "The title of the comic or story." },
    characters: { 
      type: Type.ARRAY, 
      items: { type: Type.STRING },
      description: "List of names of the main characters found."
    },
    summary: { 
      type: Type.STRING, 
      description: "A 2-sentence exciting hook/summary of the story." 
    },
    dramatizedScript: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          speaker: { 
            type: Type.STRING, 
            description: "Either 'Narrator' or a Character Name." 
          },
          text: { 
            type: Type.STRING, 
            description: "The dialogue or descriptive narration, including sound effects." 
          }
        },
        required: ['speaker', 'text']
      }
    }
  },
  required: ['title', 'characters', 'summary', 'dramatizedScript']
};
