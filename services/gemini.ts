import { GoogleGenAI, Modality } from "@google/genai";
import { ScriptLine, ProcessingResult, FileData } from "../types";
import { ANALYSIS_SYSTEM_INSTRUCTION, ANALYSIS_RESPONSE_SCHEMA } from "../prompts/analysis";
import { buildDramatizationPrompt } from "../prompts/dramatization";

const API_KEY = process.env.API_KEY as string;

/**
 * Enhanced voice configuration for accessibility
 * Each voice has characteristics suited for blind users and children:
 * - Clear, distinct voices for character differentiation
 * - Narrator uses a warm, storytelling voice
 * - Characters have varied tones for easy identification
 */
export interface CharacterVoiceConfig {
  voiceName: string;
  description: string;
  suitable_for: string[];
}

// Voice pool with detailed configuration for dynamic character assignment
// Optimized for blind users who need to distinguish characters by voice alone
const VOICE_PROFILES: Record<string, CharacterVoiceConfig> = {
  NARRATOR: {
    voiceName: 'Kore',
    description: 'Warm, calm storytelling voice - perfect for narration',
    suitable_for: ['narrator', 'storyteller', 'description']
  },
  HERO: {
    voiceName: 'Puck',
    description: 'Energetic, youthful voice - great for protagonists',
    suitable_for: ['hero', 'main character', 'protagonist', 'boy', 'young']
  },
  WISE: {
    voiceName: 'Charon',
    description: 'Deep, authoritative voice - for mentors and elders',
    suitable_for: ['mentor', 'elder', 'wise', 'old', 'king', 'father', 'wizard']
  },
  MYSTERIOUS: {
    voiceName: 'Fenrir',
    description: 'Low, intriguing voice - for villains or mysterious characters',
    suitable_for: ['villain', 'mysterious', 'dark', 'evil', 'shadow']
  },
  GENTLE: {
    voiceName: 'Zephyr',
    description: 'Soft, gentle voice - for kind characters',
    suitable_for: ['gentle', 'kind', 'mother', 'fairy', 'angel', 'girl', 'princess']
  }
};

// Character voice mapping cache
const characterVoiceMap = new Map<string, string>();

/**
 * Assigns a voice to a character based on their name or role
 * Uses intelligent matching for better audio experience
 */
export function assignVoiceToCharacter(characterName: string, existingAssignments: Map<string, string>): string {
  const lowerName = characterName.toLowerCase();
  
  // Check if already assigned
  if (existingAssignments.has(characterName)) {
    return existingAssignments.get(characterName)!;
  }
  
  // Check for narrator
  if (lowerName.includes('narrator') || lowerName.includes('storyteller')) {
    return VOICE_PROFILES.NARRATOR.voiceName;
  }
  
  // Try to match based on character traits in name
  for (const [profileKey, profile] of Object.entries(VOICE_PROFILES)) {
    for (const trait of profile.suitable_for) {
      if (lowerName.includes(trait)) {
        return profile.voiceName;
      }
    }
  }
  
  // Use consistent hash-based assignment for unmatched characters
  // This ensures the same character always gets the same voice
  const availableVoices = ['Puck', 'Charon', 'Fenrir', 'Zephyr'];
  let hash = 0;
  for (let i = 0; i < characterName.length; i++) {
    hash = characterName.charCodeAt(i) + ((hash << 5) - hash);
  }
  const index = Math.abs(hash) % availableVoices.length;
  return availableVoices[index];
}

/**
 * Creates a voice assignment map for all characters in the story
 * Returns a map of character name -> voice name
 */
export function createVoiceAssignmentMap(characters: string[], script: ScriptLine[]): Map<string, string> {
  const voiceMap = new Map<string, string>();
  
  // Get all unique speakers
  const allSpeakers = new Set<string>();
  script.forEach(line => allSpeakers.add(line.speaker));
  characters.forEach(c => allSpeakers.add(c));
  
  // Assign voices
  allSpeakers.forEach(speaker => {
    const voice = assignVoiceToCharacter(speaker, voiceMap);
    voiceMap.set(speaker, voice);
  });
  
  return voiceMap;
}

/**
 * Gets voice description for a character (useful for accessibility announcements)
 */
export function getVoiceDescription(voiceName: string): string {
  for (const profile of Object.values(VOICE_PROFILES)) {
    if (profile.voiceName === voiceName) {
      return profile.description;
    }
  }
  return 'Character voice';
}

export const createAiClient = () => new GoogleGenAI({ apiKey: API_KEY });

/**
 * Uses Gemini 2.0 Flash for high-speed multimodal analysis.
 */
export async function processComicContent(files: FileData[]): Promise<ProcessingResult> {
  const ai = createAiClient();
  
  const contentParts = files.map(f => ({
    inlineData: {
      data: f.base64,
      mimeType: f.mimeType
    }
  }));

  // Using 'gemini-2.0-flash-exp' as it is a valid, high-speed multimodal model.
  // 'gemini-2.5-flash-latest' was causing 404 errors.
  const response = await ai.models.generateContent({
    model: 'gemini-2.0-flash-exp', 
    contents: [
      {
        parts: [
          ...contentParts,
          { text: "Analyze this content." } // The system instruction handles the details
        ]
      }
    ],
    config: {
      systemInstruction: ANALYSIS_SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: ANALYSIS_RESPONSE_SCHEMA
    }
  });

  const result = JSON.parse(response.text || '{}');
  return {
    ...result,
    pageImages: files.filter(f => f.mimeType.startsWith('image/')).map(f => f.base64)
  };
}

/**
 * Generates audio for the dramatized script with intelligent voice assignment.
 * Uses gemini-2.5-flash-preview-tts for TTS.
 * Enhanced for accessibility with consistent character voices.
 * Note: Multi-speaker TTS only supports up to 2 speakers.
 */
export async function generateDramatizedAudio(script: ScriptLine[], characters: string[]): Promise<{ audio: string; voiceMap: Map<string, string> }> {
  const ai = createAiClient();
  
  // 1. Create intelligent voice assignments
  const voiceMap = createVoiceAssignmentMap(characters, script);
  const uniqueSpeakers = Array.from(voiceMap.keys());
  
  // 2. Build the prompt
  const prompt = buildDramatizationPrompt(script);

  // 3. Multi-speaker TTS only supports UP TO 2 speakers
  // If we have more, we need to use single-speaker mode or consolidate
  if (uniqueSpeakers.length <= 2) {
    // Use multi-speaker mode with intelligent voice assignment
    const speakerVoiceConfigs = uniqueSpeakers.map((speaker) => {
      const voiceName = voiceMap.get(speaker) || 'Puck';
      return {
        speaker: speaker,
        voiceConfig: { prebuiltVoiceConfig: { voiceName } }
      };
    });

    try {
      const response = await ai.models.generateContent({
        model: "gemini-2.5-flash-preview-tts",
        contents: [{ parts: [{ text: prompt }] }],
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            multiSpeakerVoiceConfig: {
              speakerVoiceConfigs: speakerVoiceConfigs
            }
          }
        }
      });

      const audioData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (audioData) {
        return { audio: audioData, voiceMap };
      }
    } catch (error: any) {
      console.warn("Multi-speaker TTS failed:", error.message);
    }
  }

  // Fallback: Use single-speaker mode (works for any number of speakers in script)
  console.log("Using single-speaker TTS mode for accessibility");
  try {
    // Use Puck as the primary voice - energetic and clear for children
    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash-preview-tts",
      contents: [{ parts: [{ text: prompt }] }],
      config: {
        responseModalities: [Modality.AUDIO],
        speechConfig: {
          voiceConfig: { 
            prebuiltVoiceConfig: { voiceName: 'Puck' } 
          }
        }
      }
    });

    const audioData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (audioData) {
      // In single-speaker mode, all characters use the same voice
      voiceMap.forEach((_, key) => voiceMap.set(key, 'Puck'));
      return { audio: audioData, voiceMap };
    }
    throw new Error("No audio data in response");
  } catch (error: any) {
    console.error("TTS generation failed:", error);
    throw error;
  }
}
