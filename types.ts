
export interface ScriptLine {
  speaker: string;
  text: string;
}

export enum AppState {
  LANDING = 'LANDING',
  PROCESSING = 'PROCESSING',
  EXPERIENCE = 'EXPERIENCE'
}

export interface ProcessingResult {
  title: string;
  characters: string[];
  summary: string;
  dramatizedScript: ScriptLine[];
  pageImages: string[]; // base64 strings
}

export interface FileData {
  base64: string;
  mimeType: string;
}
