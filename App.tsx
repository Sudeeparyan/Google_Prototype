import React, { useState, useRef, useEffect } from "react";
import { AppState, ProcessingResult, FileData } from "./types";
import {
  processComicContent,
  generateDramatizedAudio,
  createAiClient,
  getVoiceDescription,
  createVoiceAssignmentMap,
} from "./services/gemini";
import { decode, decodeAudioData, createPcmBlob } from "./services/audio";
import { LiveServerMessage, Modality } from "@google/genai";

const AudioVisualizer: React.FC<{ analyser: AnalyserNode | null }> = ({
  analyser,
}) => {
  const barsRef = useRef<HTMLDivElement[]>([]);

  useEffect(() => {
    // Reset bars if no analyzer
    if (!analyser) {
      barsRef.current.forEach((bar) => {
        if (bar) bar.style.height = "10%";
      });
      return;
    }

    const bufferLength = analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);
    let animationId: number;

    const draw = () => {
      animationId = requestAnimationFrame(draw);
      analyser.getByteFrequencyData(dataArray);

      // Focus on lower frequencies (voice range) - approx first 70% of bins
      const usefulBins = Math.floor(bufferLength * 0.7);
      const bars = 12;
      const step = Math.floor(usefulBins / bars);

      barsRef.current.forEach((bar, i) => {
        if (!bar) return;

        // Calculate average amplitude for this frequency band
        let sum = 0;
        for (let j = 0; j < step; j++) {
          sum += dataArray[i * step + j] || 0;
        }
        const avg = sum / step;

        // Map 0-255 to percentage (min 15% for visibility)
        const heightPercent = Math.max(15, (avg / 255) * 100);

        // Direct DOM update for performance
        bar.style.height = `${heightPercent}%`;
      });
    };

    draw();

    return () => {
      cancelAnimationFrame(animationId);
    };
  }, [analyser]);

  return (
    <div className="flex items-end justify-center gap-1.5 h-16 w-full px-4">
      {[...Array(12)].map((_, i) => (
        <div
          key={i}
          ref={(el) => {
            if (el) barsRef.current[i] = el;
          }}
          className="w-3 bg-gradient-to-t from-purple-600 to-pink-400 rounded-full transition-[height] duration-75 ease-linear shadow-[0_0_12px_rgba(192,132,252,0.6)]"
          style={{ height: "15%" }}
        />
      ))}
    </div>
  );
};

// Accessibility helper: announces messages to screen readers
const announceToScreenReader = (
  message: string,
  priority: "polite" | "assertive" = "polite"
) => {
  const announcement = document.createElement("div");
  announcement.setAttribute("role", "status");
  announcement.setAttribute("aria-live", priority);
  announcement.setAttribute("aria-atomic", "true");
  announcement.className = "sr-only";
  announcement.textContent = message;
  document.body.appendChild(announcement);
  setTimeout(() => announcement.remove(), 1000);
};

// Keyboard shortcut definitions
const KEYBOARD_SHORTCUTS = {
  PLAY_PAUSE: " ", // Space
  STOP: "Escape",
  VOLUME_UP: "ArrowUp",
  VOLUME_DOWN: "ArrowDown",
  SPEED_UP: "ArrowRight",
  SPEED_DOWN: "ArrowLeft",
  TOGGLE_CONTRAST: "c",
  HELP: "h",
  UPLOAD: "u",
};

const App: React.FC = () => {
  const [appState, setAppState] = useState<AppState>(AppState.LANDING);
  const [processingData, setProcessingData] = useState<ProcessingResult | null>(
    null
  );
  const [isDramatizedPlaying, setIsDramatizedPlaying] = useState(false);
  const [isDramatizedPaused, setIsDramatizedPaused] = useState(false);
  const [isGeneratingAudio, setIsGeneratingAudio] = useState(false);
  const [isLiveAgentActive, setIsLiveAgentActive] = useState(false);
  const [isLiveAgentPaused, setIsLiveAgentPaused] = useState(false);
  const [transcriptionHistory, setTranscriptionHistory] = useState<string[]>(
    []
  );
  const [speechRate, setSpeechRate] = useState(1.0);
  const [currentSubtitle, setCurrentSubtitle] = useState<{
    speaker: string;
    text: string;
  } | null>(null);
  const [subtitleIndex, setSubtitleIndex] = useState(0);
  const [highContrastMode, setHighContrastMode] = useState(false);
  const [volume, setVolume] = useState(1.0);
  const [showKeyboardHelp, setShowKeyboardHelp] = useState(false);
  const [characterVoiceMap, setCharacterVoiceMap] = useState<
    Map<string, string>
  >(new Map());
  const [isDragOver, setIsDragOver] = useState(false);
  const subtitleTimerRef = useRef<NodeJS.Timeout | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mainContentRef = useRef<HTMLDivElement>(null);
  const playButtonRef = useRef<HTMLButtonElement>(null);
  const dropZoneRef = useRef<HTMLDivElement>(null);

  const outputAudioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const liveSessionRef = useRef<any>(null);
  const dramatizedSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const dramatizedBufferRef = useRef<AudioBuffer | null>(null);
  const playbackStartTimeRef = useRef<number>(0);
  const playbackOffsetRef = useRef<number>(0);
  const gainNodeRef = useRef<GainNode | null>(null);

  // Refs for cleaning up Live Agent
  const inputAudioContextRef = useRef<AudioContext | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);

  // Effect to update playback rate in real-time for dramatized audio
  useEffect(() => {
    if (dramatizedSourceRef.current) {
      dramatizedSourceRef.current.playbackRate.value = speechRate;
    }
  }, [speechRate]);

  // Effect to update volume in real-time
  useEffect(() => {
    if (gainNodeRef.current) {
      gainNodeRef.current.gain.value = volume;
    }
  }, [volume]);

  // Global keyboard shortcuts handler
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't trigger shortcuts when typing in inputs
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement
      ) {
        return;
      }

      const key = e.key.toLowerCase();

      // Help toggle (H key)
      if (key === "h" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setShowKeyboardHelp((prev) => !prev);
        announceToScreenReader(
          showKeyboardHelp ? "Keyboard help closed" : "Keyboard help opened"
        );
        return;
      }

      // High contrast toggle (C key)
      if (key === "c" && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setHighContrastMode((prev) => !prev);
        announceToScreenReader(
          highContrastMode
            ? "High contrast mode disabled"
            : "High contrast mode enabled"
        );
        return;
      }

      // Upload shortcut (U key) - only on landing page
      if (
        key === "u" &&
        appState === AppState.LANDING &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        e.preventDefault();
        fileInputRef.current?.click();
        announceToScreenReader("Opening file browser");
        return;
      }

      // Experience page shortcuts
      if (appState === AppState.EXPERIENCE) {
        // Space - Play/Pause
        if (e.key === " " && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          if (!isGeneratingAudio) {
            playButtonRef.current?.click();
          }
          return;
        }

        // P key - Pause/Resume live agent
        if (key === "p" && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          if (isLiveAgentActive) {
            if (isLiveAgentPaused) {
              resumeLiveAgent();
            } else {
              pauseLiveAgent();
            }
          }
          return;
        }

        // Escape - Stop playback completely
        if (e.key === "Escape") {
          e.preventDefault();
          if (isDramatizedPlaying || isDramatizedPaused) {
            fullStopDramatization();
          }
          if (isLiveAgentActive) {
            cleanupLiveAgent();
            announceToScreenReader("Voice guide stopped", "assertive");
          }
          return;
        }

        // Arrow Up - Volume up
        if (e.key === "ArrowUp" && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          setVolume((prev) => {
            const newVol = Math.min(1, prev + 0.1);
            announceToScreenReader(
              `Volume ${Math.round(newVol * 100)} percent`
            );
            return newVol;
          });
          return;
        }

        // Arrow Down - Volume down
        if (e.key === "ArrowDown" && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          setVolume((prev) => {
            const newVol = Math.max(0, prev - 0.1);
            announceToScreenReader(
              `Volume ${Math.round(newVol * 100)} percent`
            );
            return newVol;
          });
          return;
        }

        // Arrow Right - Speed up
        if (e.key === "ArrowRight" && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          setSpeechRate((prev) => {
            const newRate = Math.min(2, prev + 0.1);
            announceToScreenReader(`Speed ${newRate.toFixed(1)} times`);
            return newRate;
          });
          return;
        }

        // Arrow Left - Speed down
        if (e.key === "ArrowLeft" && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          setSpeechRate((prev) => {
            const newRate = Math.max(0.5, prev - 0.1);
            announceToScreenReader(`Speed ${newRate.toFixed(1)} times`);
            return newRate;
          });
          return;
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    appState,
    isDramatizedPlaying,
    isDramatizedPaused,
    isLiveAgentActive,
    isLiveAgentPaused,
    isGeneratingAudio,
    highContrastMode,
    showKeyboardHelp,
  ]);

  const initAudio = async () => {
    if (!outputAudioContextRef.current) {
      outputAudioContextRef.current = new (window.AudioContext ||
        (window as any).webkitAudioContext)({ sampleRate: 24000 });

      // Setup Analyser
      const analyser = outputAudioContextRef.current.createAnalyser();
      analyser.fftSize = 256; // Results in 128 frequency bins
      analyser.smoothingTimeConstant = 0.6; // Smooth out the jitter
      analyser.connect(outputAudioContextRef.current.destination);
      analyserRef.current = analyser;
      console.log(
        "AudioContext created, state:",
        outputAudioContextRef.current.state
      );
    }
    // Always try to resume - browsers require user interaction
    try {
      await outputAudioContextRef.current.resume();
      console.log(
        "AudioContext resumed, state:",
        outputAudioContextRef.current.state
      );
    } catch (e) {
      console.error("Failed to resume AudioContext:", e);
    }
  };

  const cleanupLiveAgent = () => {
    if (liveSessionRef.current) {
      liveSessionRef.current.close();
      liveSessionRef.current = null;
    }
    if (micStreamRef.current) {
      micStreamRef.current
        .getTracks()
        .forEach((track: MediaStreamTrack) => track.stop());
      micStreamRef.current = null;
    }
    if (processorRef.current) {
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (inputAudioContextRef.current) {
      inputAudioContextRef.current.close();
      inputAudioContextRef.current = null;
    }
    setIsLiveAgentActive(false);
    setIsLiveAgentPaused(false);
  };

  const pauseLiveAgent = () => {
    // Mute the microphone by disabling tracks
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((track: MediaStreamTrack) => {
        track.enabled = false;
      });
    }
    setIsLiveAgentPaused(true);
    announceToScreenReader(
      "Voice guide paused. Press again to resume.",
      "assertive"
    );
  };

  const resumeLiveAgent = () => {
    // Unmute the microphone by enabling tracks
    if (micStreamRef.current) {
      micStreamRef.current.getTracks().forEach((track: MediaStreamTrack) => {
        track.enabled = true;
      });
    }
    setIsLiveAgentPaused(false);
    announceToScreenReader("Voice guide resumed. Start speaking.", "assertive");
  };

  const stopDramatization = (savePosition: boolean = false) => {
    if (dramatizedSourceRef.current) {
      try {
        // Save current playback position if pausing
        if (savePosition && outputAudioContextRef.current) {
          const currentTime = outputAudioContextRef.current.currentTime;
          const elapsed = currentTime - playbackStartTimeRef.current;
          playbackOffsetRef.current += elapsed;
        }
        dramatizedSourceRef.current.stop();
      } catch (e) {}
      dramatizedSourceRef.current = null;
    }
    // Clear subtitle timer
    if (subtitleTimerRef.current) {
      clearTimeout(subtitleTimerRef.current);
      subtitleTimerRef.current = null;
    }
    if (!savePosition) {
      // Full stop - reset everything
      setCurrentSubtitle(null);
      setSubtitleIndex(0);
      setIsDramatizedPlaying(false);
      setIsDramatizedPaused(false);
      playbackOffsetRef.current = 0;
    } else {
      // Pause - keep state but mark as paused
      setIsDramatizedPaused(true);
    }
  };

  const pauseDramatization = () => {
    stopDramatization(true);
    announceToScreenReader("Playback paused", "assertive");
  };

  const resumeDramatization = async () => {
    if (!dramatizedBufferRef.current || !outputAudioContextRef.current) return;

    // Ensure AudioContext is running
    await initAudio();

    const buffer = dramatizedBufferRef.current;
    const source = outputAudioContextRef.current.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = speechRate;

    // Always create a fresh gain node for proper connection
    gainNodeRef.current = outputAudioContextRef.current.createGain();
    gainNodeRef.current.gain.value = volume;
    gainNodeRef.current.connect(
      analyserRef.current || outputAudioContextRef.current.destination
    );

    source.connect(gainNodeRef.current);
    console.log("Resuming playback from offset:", playbackOffsetRef.current);

    source.onended = () => {
      if (!isDramatizedPaused) {
        setIsDramatizedPlaying(false);
        setIsDramatizedPaused(false);
        setCurrentSubtitle(null);
        if (subtitleTimerRef.current) {
          clearTimeout(subtitleTimerRef.current);
          subtitleTimerRef.current = null;
        }
        playbackOffsetRef.current = 0;
      }
    };

    // Start from saved position
    const offset = playbackOffsetRef.current;
    playbackStartTimeRef.current = outputAudioContextRef.current.currentTime;
    source.start(0, offset);
    dramatizedSourceRef.current = source;
    setIsDramatizedPaused(false);

    // Resume subtitles from appropriate position
    if (processingData?.dramatizedScript) {
      resumeSubtitles(processingData.dramatizedScript, speechRate, offset);
    }

    announceToScreenReader("Playback resumed", "assertive");
  };

  // Helper to resume subtitles from a specific time offset
  const resumeSubtitles = (
    script: { speaker: string; text: string }[],
    rate: number,
    offsetSeconds: number
  ) => {
    let accumulatedTime = 0;
    let startIndex = 0;

    // Find where we should start based on offset
    for (let i = 0; i < script.length; i++) {
      const line = script[i];
      const charsPerSecond = 12.5 * rate;
      const duration = Math.max(1.5, line.text.length / charsPerSecond);

      if (accumulatedTime + duration > offsetSeconds) {
        startIndex = i;
        break;
      }
      accumulatedTime += duration;
    }

    // Start subtitles from that index
    let index = startIndex;
    const showNextSubtitle = () => {
      if (index >= script.length) {
        setCurrentSubtitle(null);
        return;
      }

      const line = script[index];
      setCurrentSubtitle(line);
      setSubtitleIndex(index);

      const charsPerSecond = 12.5 * rate;
      const duration = Math.max(
        1500,
        (line.text.length / charsPerSecond) * 1000
      );

      index++;
      subtitleTimerRef.current = setTimeout(showNextSubtitle, duration);
    };

    showNextSubtitle();
  };

  // Function to display subtitles in sync with audio
  const startSubtitles = (
    script: { speaker: string; text: string }[],
    rate: number
  ) => {
    let index = 0;

    const showNextSubtitle = () => {
      if (index >= script.length) {
        setCurrentSubtitle(null);
        return;
      }

      const line = script[index];
      setCurrentSubtitle(line);
      setSubtitleIndex(index);

      // Estimate duration based on text length (roughly 150 words per minute at 1x speed)
      // Average word is ~5 characters, so ~750 chars per minute = 12.5 chars per second
      const charsPerSecond = 12.5 * rate;
      const duration = Math.max(
        1500,
        (line.text.length / charsPerSecond) * 1000
      );

      index++;
      subtitleTimerRef.current = setTimeout(showNextSubtitle, duration);
    };

    showNextSubtitle();
  };

  const fileToBase64 = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.readAsDataURL(file);
      reader.onload = () => {
        const base64String = (reader.result as string).split(",")[1];
        resolve(base64String);
      };
      reader.onerror = (error) => reject(error);
    });
  };

  // Process files (shared between file input and drag-drop)
  const processFiles = async (files: FileList | File[]) => {
    await initAudio();
    const fileArray = Array.from(files);
    if (fileArray.length === 0) return;

    // Announce file upload
    announceToScreenReader(
      `Processing ${fileArray.length} file${
        fileArray.length > 1 ? "s" : ""
      }. Please wait.`,
      "assertive"
    );
    setAppState(AppState.PROCESSING);

    try {
      const fileDataList: FileData[] = [];
      for (let i = 0; i < Math.min(fileArray.length, 5); i++) {
        const base64 = await fileToBase64(fileArray[i]);
        fileDataList.push({ base64, mimeType: fileArray[i].type });
      }

      const result = await processComicContent(fileDataList);
      setProcessingData(result);

      // Pre-compute voice map for characters
      if (result.characters && result.dramatizedScript) {
        const voiceMap = createVoiceAssignmentMap(
          result.characters,
          result.dramatizedScript
        );
        setCharacterVoiceMap(voiceMap);
      }

      announceToScreenReader(
        `Story loaded successfully! "${result.title}" with ${result.characters.length} characters. Press Space to start playing.`,
        "assertive"
      );
      setAppState(AppState.EXPERIENCE);
    } catch (error: any) {
      console.error("Processing failed", error);
      const isAuthError =
        error.message?.includes("403") ||
        error.message?.includes("400") ||
        error.toString().toLowerCase().includes("key");
      const errorMsg = isAuthError
        ? "Authentication Error: Please check that your API_KEY is correctly set in the environment."
        : "Failed to process the comic. Please try a clearer PDF or images.";
      announceToScreenReader(errorMsg, "assertive");
      alert(errorMsg);
      setAppState(AppState.LANDING);
    }
  };

  const handleFileUpload = async (
    event: React.ChangeEvent<HTMLInputElement>
  ) => {
    const files = event.target.files;
    if (!files || files.length === 0) return;
    await processFiles(files);
  };

  // Drag and drop handlers for accessibility
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isDragOver) {
      setIsDragOver(true);
      announceToScreenReader("File detected. Drop to upload.");
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);

    const files = e.dataTransfer.files;
    if (files.length > 0) {
      // Filter valid file types
      const fileArray = Array.from(files) as File[];
      const validFiles = fileArray.filter(
        (f) => f.type.startsWith("image/") || f.type === "application/pdf"
      );

      if (validFiles.length === 0) {
        announceToScreenReader(
          "Invalid file type. Please drop image files or a PDF.",
          "assertive"
        );
        return;
      }

      announceToScreenReader(
        `${validFiles.length} valid file${
          validFiles.length > 1 ? "s" : ""
        } detected. Starting upload.`
      );
      await processFiles(validFiles);
    }
  };

  const playDramatization = async () => {
    await initAudio();

    // If paused, resume instead of starting fresh
    if (isDramatizedPaused) {
      await resumeDramatization();
      return;
    }

    // If playing, pause it
    if (isDramatizedPlaying) {
      pauseDramatization();
      return;
    }

    setIsGeneratingAudio(true);
    try {
      const result = await generateDramatizedAudio(
        processingData!.dramatizedScript,
        processingData!.characters
      );

      // Store the voice map for accessibility
      setCharacterVoiceMap(result.voiceMap);

      if (result.audio) {
        console.log("Audio data received, length:", result.audio.length);
        const audioData = decode(result.audio);
        console.log("Decoded audio data, bytes:", audioData.length);
        const buffer = await decodeAudioData(
          audioData,
          outputAudioContextRef.current!,
          24000,
          1
        );
        console.log(
          "AudioBuffer created, duration:",
          buffer.duration,
          "seconds"
        );

        // Store buffer for pause/resume
        dramatizedBufferRef.current = buffer;
        playbackOffsetRef.current = 0;

        const source = outputAudioContextRef.current!.createBufferSource();
        source.buffer = buffer;

        // Apply initial speech rate
        source.playbackRate.value = speechRate;

        // Always create a fresh gain node to ensure proper connection
        gainNodeRef.current = outputAudioContextRef.current!.createGain();
        gainNodeRef.current.gain.value = volume;

        // Connect: source -> gain -> analyser -> destination
        if (analyserRef.current) {
          gainNodeRef.current.connect(analyserRef.current);
          console.log("Audio chain: source -> gain -> analyser -> destination");
        } else {
          gainNodeRef.current.connect(
            outputAudioContextRef.current!.destination
          );
          console.log("Audio chain: source -> gain -> destination");
        }
        source.connect(gainNodeRef.current);

        source.onended = () => {
          if (!isDramatizedPaused) {
            setIsDramatizedPlaying(false);
            setIsDramatizedPaused(false);
            setCurrentSubtitle(null);
            if (subtitleTimerRef.current) {
              clearTimeout(subtitleTimerRef.current);
              subtitleTimerRef.current = null;
            }
            playbackOffsetRef.current = 0;
          }
        };

        stopDramatization(false); // Safety check - full stop
        playbackStartTimeRef.current =
          outputAudioContextRef.current!.currentTime;
        console.log(
          "Starting audio playback, AudioContext state:",
          outputAudioContextRef.current!.state
        );
        source.start();
        dramatizedSourceRef.current = source;
        setIsDramatizedPlaying(true);
        console.log("Audio playback started successfully");

        // Start subtitle display
        startSubtitles(processingData!.dramatizedScript, speechRate);
      }
    } catch (error: any) {
      console.error("TTS Generation failed", error);
      const errorMessage = error.message || error.toString();
      const isAuthError =
        errorMessage.includes("403") ||
        errorMessage.includes("401") ||
        errorMessage.toLowerCase().includes("key") ||
        errorMessage.toLowerCase().includes("permission");
      const isModelError =
        errorMessage.includes("404") ||
        errorMessage.toLowerCase().includes("model") ||
        errorMessage.toLowerCase().includes("not found");

      if (isAuthError) {
        alert(
          "Authentication Failed: Please verify your API Key has access to the Gemini TTS models."
        );
      } else if (isModelError) {
        alert(
          "Model Error: The TTS model may not be available. Please check API access and try again."
        );
      } else {
        alert(`Voice generation failed: ${errorMessage}`);
      }
    } finally {
      setIsGeneratingAudio(false);
    }
  };

  // Fully stop dramatization (not pause)
  const fullStopDramatization = () => {
    stopDramatization(false);
    dramatizedBufferRef.current = null;
    announceToScreenReader("Playback stopped", "assertive");
  };

  const toggleLiveAgent = async () => {
    await initAudio();

    if (isLiveAgentActive) {
      cleanupLiveAgent();
      return;
    }

    // Stop dramatization if playing
    stopDramatization();

    setIsLiveAgentActive(true);
    try {
      const ai = createAiClient();
      const inputCtx = new (window.AudioContext ||
        (window as any).webkitAudioContext)({ sampleRate: 16000 });
      inputAudioContextRef.current = inputCtx;

      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micStreamRef.current = stream;

      const sessionPromise = ai.live.connect({
        model: "gemini-2.5-flash-native-audio-preview-12-2025",
        config: {
          responseModalities: [Modality.AUDIO],
          systemInstruction: `You are a friendly comic guide for kids. You know the book: "${processingData?.title}". Summary: ${processingData?.summary}. Help the user understand what's happening.`,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: "Puck" },
              // Attempting to pass speakingRate implicitly if supported in future/beta versions
              // @ts-ignore - speakingRate might not be in the strict types yet
              // speakingRate: speechRate
            },
          },
        },
        callbacks: {
          onopen: () => {
            const source = inputCtx.createMediaStreamSource(stream);
            const processor = inputCtx.createScriptProcessor(4096, 1, 1);
            processorRef.current = processor;

            processor.onaudioprocess = (e) => {
              const inputData = e.inputBuffer.getChannelData(0);
              const pcmBlob = createPcmBlob(inputData);
              // Use sessionPromise directly to avoid stale closures
              sessionPromise.then((s) => {
                try {
                  s.sendRealtimeInput({ media: pcmBlob });
                } catch (err) {}
              });
            };
            source.connect(processor);
            processor.connect(inputCtx.destination);
          },
          onmessage: async (msg: LiveServerMessage) => {
            if (msg.serverContent?.modelTurn?.parts[0]?.inlineData?.data) {
              const base64 =
                msg.serverContent.modelTurn.parts[0].inlineData.data;
              const audioBuffer = await decodeAudioData(
                decode(base64),
                outputAudioContextRef.current!,
                24000,
                1
              );
              const source =
                outputAudioContextRef.current!.createBufferSource();
              source.buffer = audioBuffer;

              // Apply speech rate to live chunks for consistent experience
              // This is a client-side fallback since Live API config for speed is experimental/undocumented
              source.playbackRate.value = speechRate;

              // Connect to Analyser (which is connected to destination)
              if (analyserRef.current) {
                source.connect(analyserRef.current);
              } else {
                source.connect(outputAudioContextRef.current!.destination);
              }

              source.start();
            }
            if (msg.serverContent?.outputTranscription) {
              setTranscriptionHistory((prev) => [
                ...prev.slice(-4),
                `Agent: ${msg.serverContent!.outputTranscription!.text}`,
              ]);
            }
            if (msg.serverContent?.inputTranscription) {
              setTranscriptionHistory((prev) => [
                ...prev.slice(-4),
                `You: ${msg.serverContent!.inputTranscription!.text}`,
              ]);
            }
          },
          onerror: (e) => {
            console.error("Live agent error", e);
            cleanupLiveAgent();
            alert(
              "Live Agent connection error. Please check your network and API Key."
            );
          },
          onclose: () => cleanupLiveAgent(),
        },
      });

      liveSessionRef.current = await sessionPromise;
    } catch (err: any) {
      console.error("Failed to start Live Agent", err);
      const isAuthError =
        err.message?.includes("403") ||
        err.toString().toLowerCase().includes("key");
      alert(
        isAuthError
          ? "Authentication Failed: Please check your API Key settings."
          : "Microphone access is required for the voice guide."
      );
      cleanupLiveAgent();
    }
  };

  const handleReset = () => {
    cleanupLiveAgent();
    stopDramatization();
    setProcessingData(null);
    setTranscriptionHistory([]);
    setAppState(AppState.LANDING);
  };

  return (
    <div
      className={`min-h-screen flex flex-col p-4 md:p-8 font-sans selection:bg-purple-500/30 ${
        highContrastMode ? "bg-black text-white" : "bg-slate-950 text-slate-100"
      }`}
      role="application"
      aria-label="ComicVoice - Accessible Story Reader for Blind Users and Children"
    >
      {/* Skip to main content link for keyboard users */}
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:top-4 focus:left-4 focus:z-50 focus:px-6 focus:py-3 focus:bg-purple-600 focus:text-white focus:rounded-lg focus:font-bold"
      >
        Skip to main content
      </a>

      {/* Screen reader live region for announcements */}
      <div
        id="sr-announcements"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      ></div>

      {/* Keyboard Help Modal */}
      {showKeyboardHelp && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label="Keyboard shortcuts help"
          onClick={() => setShowKeyboardHelp(false)}
        >
          <div
            className={`max-w-lg w-full mx-4 p-8 rounded-3xl shadow-2xl ${
              highContrastMode
                ? "bg-black border-4 border-yellow-400"
                : "bg-slate-900 border-2 border-purple-500"
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            <h2 className="text-2xl font-black mb-6 text-center">
              ⌨️ Keyboard Shortcuts
            </h2>
            <div className="space-y-3">
              <div
                className={`flex justify-between items-center p-3 rounded-xl ${
                  highContrastMode ? "bg-gray-900" : "bg-slate-800"
                }`}
              >
                <span className="font-bold">Play / Pause Story</span>
                <kbd className="px-3 py-1 bg-purple-600 rounded-lg font-mono">
                  Space
                </kbd>
              </div>
              <div
                className={`flex justify-between items-center p-3 rounded-xl ${
                  highContrastMode ? "bg-gray-900" : "bg-slate-800"
                }`}
              >
                <span className="font-bold">Stop Playback Completely</span>
                <kbd className="px-3 py-1 bg-purple-600 rounded-lg font-mono">
                  Esc
                </kbd>
              </div>
              <div
                className={`flex justify-between items-center p-3 rounded-xl ${
                  highContrastMode ? "bg-gray-900" : "bg-slate-800"
                }`}
              >
                <span className="font-bold">Pause/Resume Voice Guide</span>
                <kbd className="px-3 py-1 bg-purple-600 rounded-lg font-mono">
                  P
                </kbd>
              </div>
              <div
                className={`flex justify-between items-center p-3 rounded-xl ${
                  highContrastMode ? "bg-gray-900" : "bg-slate-800"
                }`}
              >
                <span className="font-bold">Volume Up / Down</span>
                <kbd className="px-3 py-1 bg-purple-600 rounded-lg font-mono">
                  ↑ ↓
                </kbd>
              </div>
              <div
                className={`flex justify-between items-center p-3 rounded-xl ${
                  highContrastMode ? "bg-gray-900" : "bg-slate-800"
                }`}
              >
                <span className="font-bold">Speed Up / Down</span>
                <kbd className="px-3 py-1 bg-purple-600 rounded-lg font-mono">
                  ← →
                </kbd>
              </div>
              <div
                className={`flex justify-between items-center p-3 rounded-xl ${
                  highContrastMode ? "bg-gray-900" : "bg-slate-800"
                }`}
              >
                <span className="font-bold">Upload File</span>
                <kbd className="px-3 py-1 bg-purple-600 rounded-lg font-mono">
                  U
                </kbd>
              </div>
              <div
                className={`flex justify-between items-center p-3 rounded-xl ${
                  highContrastMode ? "bg-gray-900" : "bg-slate-800"
                }`}
              >
                <span className="font-bold">High Contrast</span>
                <kbd className="px-3 py-1 bg-purple-600 rounded-lg font-mono">
                  C
                </kbd>
              </div>
              <div
                className={`flex justify-between items-center p-3 rounded-xl ${
                  highContrastMode ? "bg-gray-900" : "bg-slate-800"
                }`}
              >
                <span className="font-bold">Show/Hide Help</span>
                <kbd className="px-3 py-1 bg-purple-600 rounded-lg font-mono">
                  H
                </kbd>
              </div>
            </div>
            <button
              onClick={() => setShowKeyboardHelp(false)}
              className={`mt-6 w-full py-4 rounded-2xl font-bold text-lg transition-all ${
                highContrastMode
                  ? "bg-yellow-400 text-black hover:bg-yellow-300"
                  : "bg-purple-600 hover:bg-purple-500"
              }`}
              aria-label="Close keyboard help"
            >
              Close (Press H or Escape)
            </button>
          </div>
        </div>
      )}

      <header
        className="flex justify-between items-center mb-10 max-w-6xl mx-auto w-full"
        role="banner"
      >
        <div className="flex items-center gap-4">
          <div
            className="w-14 h-14 bg-gradient-to-br from-purple-500 to-indigo-600 rounded-2xl flex items-center justify-center shadow-xl shadow-purple-500/20"
            aria-hidden="true"
          >
            <svg
              className="w-9 h-9 text-white"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253"
              />
            </svg>
          </div>
          <div>
            <h1 className="text-3xl font-black comic-font tracking-wide bg-clip-text text-transparent bg-gradient-to-r from-purple-400 to-pink-500">
              ComicVoice
            </h1>
            <p className="text-xs font-bold text-slate-500 uppercase tracking-widest">
              Vision-Powered Storyteller
            </p>
          </div>
        </div>

        {/* Accessibility Controls */}
        <div
          className="flex items-center gap-3"
          role="group"
          aria-label="Accessibility controls"
        >
          <button
            onClick={() => {
              setShowKeyboardHelp(true);
              announceToScreenReader("Keyboard shortcuts help opened");
            }}
            className={`p-3 rounded-xl font-bold text-sm transition-all ${
              highContrastMode
                ? "bg-yellow-400 text-black"
                : "bg-slate-800 text-slate-300 hover:bg-slate-700"
            }`}
            aria-label="Show keyboard shortcuts. Press H anytime."
          >
            <svg
              className="w-6 h-6"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
              />
            </svg>
          </button>
          <button
            onClick={() => {
              setHighContrastMode(!highContrastMode);
              announceToScreenReader(
                highContrastMode
                  ? "High contrast mode disabled"
                  : "High contrast mode enabled"
              );
            }}
            className={`p-3 rounded-xl font-bold text-sm transition-all ${
              highContrastMode
                ? "bg-yellow-400 text-black"
                : "bg-slate-800 text-slate-300 hover:bg-slate-700"
            }`}
            aria-label={`High contrast mode: ${
              highContrastMode ? "On" : "Off"
            }. Press C to toggle`}
            aria-pressed={highContrastMode}
          >
            <svg
              className="w-6 h-6"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"
              />
            </svg>
          </button>
        </div>
      </header>

      <main
        id="main-content"
        ref={mainContentRef}
        className="flex-1 max-w-5xl mx-auto w-full flex flex-col items-center justify-center"
        role="main"
        aria-label="Main content area"
      >
        {appState === AppState.LANDING && (
          <div
            className="text-center animate-in fade-in slide-in-from-bottom-6 duration-1000 w-full"
            role="region"
            aria-label="Welcome section"
          >
            <h2 className="text-5xl md:text-7xl font-black mb-8 leading-[1.1]">
              Hear the{" "}
              <span className="text-transparent bg-clip-text bg-gradient-to-r from-amber-400 to-orange-500">
                Magic
              </span>{" "}
              <br />
              in Every Story.
            </h2>
            <p className="text-xl text-slate-400 mb-6 max-w-xl mx-auto leading-relaxed font-medium">
              Upload photos of comic pages or a full PDF. We'll turn them into a
              multi-character audio drama for everyone.
            </p>

            {/* Audio instructions for blind users */}
            <div
              className={`mb-8 p-4 rounded-2xl max-w-xl mx-auto ${
                highContrastMode
                  ? "bg-gray-900 border-2 border-yellow-400"
                  : "bg-slate-800/50"
              }`}
              role="note"
              aria-label="Instructions for screen reader users"
            >
              <p className="text-lg text-slate-300 font-medium">
                <span className="text-purple-400 font-bold">
                  ♿ Accessibility:
                </span>{" "}
                Press U to upload, H for help. Drag and drop files or click the
                button below.
              </p>
            </div>

            {/* Drag and Drop Zone */}
            <div
              ref={dropZoneRef}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={`relative w-full max-w-2xl mx-auto p-8 rounded-[2rem] border-4 border-dashed transition-all duration-300 mb-6 ${
                isDragOver
                  ? highContrastMode
                    ? "bg-yellow-400/20 border-yellow-400 scale-105"
                    : "bg-purple-600/20 border-purple-400 scale-105"
                  : highContrastMode
                  ? "bg-gray-900/50 border-gray-600 hover:border-yellow-400"
                  : "bg-slate-800/30 border-slate-700 hover:border-purple-500"
              }`}
              role="region"
              aria-label="Drop zone for file upload. Drag files here or use the upload button."
              aria-dropeffect="copy"
            >
              {isDragOver && (
                <div className="absolute inset-0 flex items-center justify-center bg-purple-600/30 rounded-[2rem] backdrop-blur-sm z-10">
                  <p className="text-3xl font-black text-white">
                    📥 Drop files here!
                  </p>
                </div>
              )}

              <div className="flex flex-col items-center gap-6">
                {/* Upload icon */}
                <div
                  className={`p-6 rounded-full ${
                    highContrastMode
                      ? "bg-yellow-400 text-black"
                      : "bg-purple-600/30"
                  }`}
                  aria-hidden="true"
                >
                  <svg
                    className="w-16 h-16"
                    fill="none"
                    viewBox="0 0 24 24"
                    stroke="currentColor"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
                    />
                  </svg>
                </div>

                <p
                  className={`text-xl font-bold ${
                    highContrastMode ? "text-white" : "text-slate-300"
                  }`}
                >
                  Drag & drop comic pages here
                </p>
                <p
                  className={`text-sm ${
                    highContrastMode ? "text-gray-400" : "text-slate-500"
                  }`}
                >
                  Or click the button below to browse
                </p>

                <label
                  className={`group relative inline-flex items-center justify-center px-10 py-5 font-black text-white transition-all duration-300 rounded-2xl cursor-pointer hover:scale-105 active:scale-95 shadow-xl min-h-[64px] focus-within:ring-4 focus-within:ring-purple-400 focus-within:ring-offset-2 ${
                    highContrastMode
                      ? "bg-yellow-500 text-black hover:bg-yellow-400 focus-within:ring-offset-black"
                      : "bg-purple-600 hover:bg-purple-500 shadow-purple-500/40 focus-within:ring-offset-slate-950"
                  }`}
                  tabIndex={0}
                  role="button"
                  aria-label="Upload comic pages or PDF file. Supports up to 5 files. Press Enter or Space to open file browser."
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      fileInputRef.current?.click();
                    }
                  }}
                >
                  <span className="flex items-center gap-3 text-xl uppercase tracking-wider">
                    <svg
                      className="w-8 h-8"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      aria-hidden="true"
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                      />
                    </svg>
                    Upload Pages or PDF
                  </span>
                  <input
                    ref={fileInputRef}
                    type="file"
                    className="sr-only"
                    accept="image/*,.pdf"
                    multiple
                    onChange={handleFileUpload}
                    aria-label="Select comic pages or PDF files to upload"
                  />
                </label>
              </div>
            </div>

            <div
              className="flex items-center justify-center gap-2 text-slate-500 font-bold uppercase text-xs"
              aria-hidden="true"
            >
              <span className="w-8 h-[2px] bg-slate-800"></span>
              Supports PDF, PNG, JPG (max 5 files)
              <span className="w-8 h-[2px] bg-slate-800"></span>
            </div>
            <p className="sr-only">
              Supported file formats: PDF, PNG, and JPG images. Maximum 5 files.
            </p>
          </div>
        )}

        {appState === AppState.PROCESSING && (
          <div
            className="flex flex-col items-center gap-10"
            role="status"
            aria-live="polite"
            aria-label="Processing your comic. Please wait."
          >
            <div className="relative" aria-hidden="true">
              <div className="w-40 h-40 border-[6px] border-purple-500/10 rounded-full"></div>
              <div className="absolute inset-0 w-40 h-40 border-[6px] border-purple-500 rounded-full border-t-transparent animate-spin"></div>
              <div className="absolute inset-4 bg-slate-900 rounded-full flex items-center justify-center">
                <svg
                  className="w-16 h-16 text-purple-400 animate-pulse"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={1.5}
                    d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
                  />
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={1.5}
                    d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
                  />
                </svg>
              </div>
            </div>
            <div className="text-center space-y-4">
              <h3
                className="text-3xl font-black comic-font text-white"
                aria-hidden="true"
              >
                Reading the content...
              </h3>
              <p
                className="text-slate-400 font-medium text-lg"
                aria-hidden="true"
              >
                Analyzing panels, text, and character expressions.
              </p>
              {/* Screen reader friendly message */}
              <p className="sr-only">
                Please wait while we analyze your comic. This may take a moment.
                We are identifying characters, reading dialogue, and preparing
                your audio story.
              </p>
            </div>
          </div>
        )}

        {appState === AppState.EXPERIENCE && processingData && (
          <div
            className="w-full space-y-8 animate-in zoom-in-95 duration-700"
            role="region"
            aria-label={`Story experience for ${processingData.title}`}
          >
            <div
              className={`p-10 rounded-[3rem] border-2 backdrop-blur-md shadow-2xl relative overflow-hidden ${
                highContrastMode
                  ? "bg-black border-yellow-400"
                  : "bg-slate-900/60 border-slate-800"
              }`}
            >
              <div className="relative z-10">
                {/* Story info section */}
                <div role="article" aria-label="Story information">
                  <h2 className="text-4xl font-black mb-2 comic-font text-transparent bg-clip-text bg-gradient-to-r from-purple-400 to-pink-400">
                    {processingData.title}
                  </h2>
                  <p
                    className={`text-lg mb-6 max-w-2xl font-medium leading-relaxed ${
                      highContrastMode ? "text-gray-200" : "text-slate-400"
                    }`}
                  >
                    {processingData.summary}
                  </p>

                  {/* Character list announcement for screen readers */}
                  <div className="sr-only" aria-live="polite">
                    Story characters: {processingData.characters.join(", ")}.
                    Each character has a unique voice to help you identify them.
                    Use the play button to listen to the full audio drama, or
                    the ask questions button to talk with a voice guide.
                  </div>

                  {/* Visual character list with voice info */}
                  <div
                    className="mb-6"
                    role="region"
                    aria-label="Characters in this story"
                  >
                    <h3
                      className={`text-sm font-bold uppercase tracking-wider mb-3 ${
                        highContrastMode ? "text-yellow-400" : "text-purple-400"
                      }`}
                    >
                      🎭 Story Characters
                    </h3>
                    <div className="flex flex-wrap gap-3" role="list">
                      {processingData.characters.map((char, idx) => {
                        const voiceName = characterVoiceMap.get(char);
                        const voiceDesc = voiceName
                          ? getVoiceDescription(voiceName)
                          : "";
                        return (
                          <div
                            key={idx}
                            className={`px-4 py-2 rounded-2xl text-sm font-bold flex items-center gap-2 ${
                              highContrastMode
                                ? "bg-yellow-400 text-black"
                                : "bg-purple-600/30 text-purple-300"
                            }`}
                            role="listitem"
                            aria-label={`${char}${
                              voiceDesc ? `, voice: ${voiceDesc}` : ""
                            }`}
                          >
                            <span className="text-lg" aria-hidden="true">
                              👤
                            </span>
                            <span>{char}</span>
                            {voiceName && (
                              <span
                                className={`text-xs opacity-70 ${
                                  highContrastMode ? "text-gray-700" : ""
                                }`}
                                aria-hidden="true"
                              >
                                ({voiceName})
                              </span>
                            )}
                          </div>
                        );
                      })}
                      {/* Always show narrator */}
                      <div
                        className={`px-4 py-2 rounded-2xl text-sm font-bold flex items-center gap-2 ${
                          highContrastMode
                            ? "bg-green-400 text-black"
                            : "bg-green-600/30 text-green-300"
                        }`}
                        role="listitem"
                        aria-label="Narrator, voice: Warm storytelling voice"
                      >
                        <span className="text-lg" aria-hidden="true">
                          📖
                        </span>
                        <span>Narrator</span>
                        <span
                          className={`text-xs opacity-70`}
                          aria-hidden="true"
                        >
                          (Kore)
                        </span>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Audio Controls Section */}
                <div
                  className="mb-8 w-full"
                  role="group"
                  aria-label="Audio playback controls"
                >
                  {/* Speech Rate Control Slider */}
                  <div className="flex flex-col sm:flex-row justify-center gap-4 mb-4">
                    <div
                      className={`w-full max-w-md p-6 rounded-3xl border flex items-center gap-4 ${
                        highContrastMode
                          ? "bg-gray-900 border-yellow-400"
                          : "bg-slate-800/50 border-slate-700"
                      }`}
                    >
                      <label
                        htmlFor="speech-rate-slider"
                        className={`font-bold uppercase text-xs tracking-wider whitespace-nowrap ${
                          highContrastMode ? "text-white" : "text-slate-400"
                        }`}
                      >
                        Speech Speed
                      </label>
                      <input
                        id="speech-rate-slider"
                        type="range"
                        min="0.5"
                        max="2.0"
                        step="0.1"
                        value={speechRate}
                        onChange={(e) => {
                          const newRate = parseFloat(e.target.value);
                          setSpeechRate(newRate);
                          announceToScreenReader(
                            `Speech speed set to ${newRate.toFixed(1)} times`
                          );
                        }}
                        className="w-full accent-purple-500 h-3 bg-slate-700 rounded-lg appearance-none cursor-pointer"
                        aria-label={`Speech speed: ${speechRate.toFixed(
                          1
                        )} times normal. Use left and right arrows to adjust.`}
                        aria-valuemin={0.5}
                        aria-valuemax={2.0}
                        aria-valuenow={speechRate}
                        aria-valuetext={`${speechRate.toFixed(
                          1
                        )} times normal speed`}
                      />
                      <span
                        className={`font-mono font-bold w-16 text-right ${
                          highContrastMode ? "text-yellow-400" : "text-white"
                        }`}
                        aria-hidden="true"
                      >
                        {speechRate.toFixed(1)}x
                      </span>
                    </div>

                    {/* Volume Control */}
                    <div
                      className={`w-full max-w-xs p-6 rounded-3xl border flex items-center gap-4 ${
                        highContrastMode
                          ? "bg-gray-900 border-yellow-400"
                          : "bg-slate-800/50 border-slate-700"
                      }`}
                    >
                      <label
                        htmlFor="volume-slider"
                        className={`font-bold uppercase text-xs tracking-wider whitespace-nowrap ${
                          highContrastMode ? "text-white" : "text-slate-400"
                        }`}
                      >
                        Volume
                      </label>
                      <input
                        id="volume-slider"
                        type="range"
                        min="0"
                        max="1"
                        step="0.1"
                        value={volume}
                        onChange={(e) => {
                          const newVol = parseFloat(e.target.value);
                          setVolume(newVol);
                          announceToScreenReader(
                            `Volume set to ${Math.round(newVol * 100)} percent`
                          );
                        }}
                        className="w-full accent-purple-500 h-3 bg-slate-700 rounded-lg appearance-none cursor-pointer"
                        aria-label={`Volume: ${Math.round(
                          volume * 100
                        )} percent`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={Math.round(volume * 100)}
                        aria-valuetext={`${Math.round(volume * 100)} percent`}
                      />
                      <span
                        className={`font-mono font-bold w-12 text-right ${
                          highContrastMode ? "text-yellow-400" : "text-white"
                        }`}
                        aria-hidden="true"
                      >
                        {Math.round(volume * 100)}%
                      </span>
                    </div>
                  </div>
                </div>

                {/* Main action buttons */}
                <div
                  className="grid grid-cols-1 sm:grid-cols-2 gap-8"
                  role="group"
                  aria-label="Story playback options"
                >
                  <div className="relative">
                    <button
                      ref={playButtonRef}
                      onClick={() => {
                        playDramatization();
                        if (
                          !isDramatizedPlaying &&
                          !isDramatizedPaused &&
                          !isGeneratingAudio
                        ) {
                          announceToScreenReader(
                            "Starting audio drama. Please wait while audio loads.",
                            "assertive"
                          );
                        } else if (isDramatizedPlaying) {
                          announceToScreenReader(
                            "Pausing audio playback.",
                            "assertive"
                          );
                        } else if (isDramatizedPaused) {
                          announceToScreenReader(
                            "Resuming audio playback.",
                            "assertive"
                          );
                        }
                      }}
                      disabled={isGeneratingAudio}
                      aria-label={
                        isGeneratingAudio
                          ? "Loading audio, please wait"
                          : isDramatizedPlaying
                          ? "Pause the story. Press Space to pause playback."
                          : isDramatizedPaused
                          ? "Resume the story. Press Space to continue listening."
                          : "Start the audio drama. Press Space to begin listening."
                      }
                      aria-pressed={isDramatizedPlaying}
                      className={`group w-full flex flex-col items-center justify-center gap-6 p-10 rounded-[2.5rem] transition-all duration-500 border-4 min-h-[200px] focus:outline-none focus:ring-4 focus:ring-purple-400 focus:ring-offset-2 ${
                        highContrastMode
                          ? "focus:ring-offset-black"
                          : "focus:ring-offset-slate-950"
                      } ${
                        isDramatizedPlaying
                          ? highContrastMode
                            ? "bg-yellow-500 border-yellow-300 text-black"
                            : "bg-purple-600 border-purple-400 shadow-[0_0_40px_rgba(168,85,247,0.4)] scale-105"
                          : isDramatizedPaused
                          ? highContrastMode
                            ? "bg-orange-400 border-orange-300 text-black paused-indicator"
                            : "bg-orange-500 border-orange-400 shadow-[0_0_40px_rgba(249,115,22,0.4)] paused-indicator"
                          : highContrastMode
                          ? "bg-gray-900 border-yellow-400 hover:bg-gray-800"
                          : "bg-slate-800/80 border-slate-700 hover:border-purple-500 hover:bg-slate-800"
                      }`}
                    >
                      <div
                        className={`p-6 rounded-3xl transition-transform duration-500 ${
                          isDramatizedPlaying
                            ? "bg-white text-purple-600 scale-110"
                            : isDramatizedPaused
                            ? "bg-white text-orange-500 scale-110"
                            : "bg-purple-600 text-white group-hover:scale-110"
                        }`}
                        aria-hidden="true"
                      >
                        {isGeneratingAudio ? (
                          <div className="w-12 h-12 border-4 border-white border-t-transparent rounded-full animate-spin"></div>
                        ) : isDramatizedPlaying ? (
                          <svg
                            className="w-12 h-12"
                            fill="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <rect x="6" y="4" width="4" height="16" />
                            <rect x="14" y="4" width="4" height="16" />
                          </svg>
                        ) : isDramatizedPaused ? (
                          <svg
                            className="w-12 h-12"
                            fill="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path d="M8 5v14l11-7z" />
                          </svg>
                        ) : (
                          <svg
                            className="w-12 h-12"
                            fill="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path d="M8 5v14l11-7z" />
                          </svg>
                        )}
                      </div>
                      <div className="text-center">
                        <span className="text-2xl font-black uppercase tracking-widest block mb-1">
                          {isGeneratingAudio
                            ? "Loading..."
                            : isDramatizedPlaying
                            ? "Pause"
                            : isDramatizedPaused
                            ? "Resume"
                            : "Start Drama"}
                        </span>
                        <p className="text-sm font-bold opacity-60">
                          {isDramatizedPaused
                            ? "Story Paused"
                            : "Full Voice Acting"}
                        </p>
                      </div>
                    </button>

                    {/* Stop button - only show when playing or paused */}
                    {(isDramatizedPlaying || isDramatizedPaused) && (
                      <button
                        onClick={() => {
                          fullStopDramatization();
                        }}
                        className={`absolute -top-3 -right-3 w-12 h-12 rounded-full flex items-center justify-center transition-all shadow-lg focus:outline-none focus:ring-2 focus:ring-red-400 ${
                          highContrastMode
                            ? "bg-red-500 text-white hover:bg-red-400"
                            : "bg-red-500 text-white hover:bg-red-400"
                        }`}
                        aria-label="Stop playback completely and reset"
                      >
                        <svg
                          className="w-6 h-6"
                          fill="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <rect x="6" y="6" width="12" height="12" />
                        </svg>
                      </button>
                    )}
                  </div>

                  <div className="relative">
                    <button
                      onClick={() => {
                        if (isLiveAgentActive && !isLiveAgentPaused) {
                          pauseLiveAgent();
                        } else if (isLiveAgentActive && isLiveAgentPaused) {
                          resumeLiveAgent();
                        } else {
                          toggleLiveAgent();
                          announceToScreenReader(
                            "Starting voice guide. Speak into your microphone to ask questions about the story.",
                            "assertive"
                          );
                        }
                      }}
                      aria-label={
                        isLiveAgentActive
                          ? isLiveAgentPaused
                            ? "Resume voice guide. Currently paused."
                            : "Pause voice guide. Currently listening for your questions."
                          : "Start voice guide. Ask questions about the story using your microphone."
                      }
                      aria-pressed={isLiveAgentActive}
                      className={`group w-full flex flex-col items-center justify-center gap-6 p-10 rounded-[2.5rem] transition-all duration-500 border-4 min-h-[200px] focus:outline-none focus:ring-4 focus:ring-green-400 focus:ring-offset-2 ${
                        highContrastMode
                          ? "focus:ring-offset-black"
                          : "focus:ring-offset-slate-950"
                      } ${
                        isLiveAgentActive && !isLiveAgentPaused
                          ? highContrastMode
                            ? "bg-green-500 border-green-300 text-black"
                            : "bg-green-600 border-green-400 shadow-[0_0_40px_rgba(34,197,94,0.4)] scale-105"
                          : isLiveAgentPaused
                          ? highContrastMode
                            ? "bg-orange-400 border-orange-300 text-black paused-indicator"
                            : "bg-orange-500 border-orange-400 shadow-[0_0_40px_rgba(249,115,22,0.4)] paused-indicator"
                          : highContrastMode
                          ? "bg-gray-900 border-green-400 hover:bg-gray-800"
                          : "bg-slate-800/80 border-slate-700 hover:border-green-500 hover:bg-slate-800"
                      }`}
                    >
                      <div
                        className={`p-6 rounded-3xl transition-transform duration-500 ${
                          isLiveAgentActive && !isLiveAgentPaused
                            ? "bg-white text-green-600 scale-110"
                            : isLiveAgentPaused
                            ? "bg-white text-orange-500 scale-110"
                            : "bg-green-600 text-white group-hover:scale-110"
                        }`}
                        aria-hidden="true"
                      >
                        {isLiveAgentPaused ? (
                          <svg
                            className="w-12 h-12"
                            fill="currentColor"
                            viewBox="0 0 24 24"
                          >
                            <path d="M8 5v14l11-7z" />
                          </svg>
                        ) : (
                          <svg
                            className="w-12 h-12"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                            aria-hidden="true"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2.5}
                              d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"
                            />
                          </svg>
                        )}
                      </div>
                      <div className="text-center">
                        <span className="text-2xl font-black uppercase tracking-widest block mb-1">
                          {isLiveAgentActive && !isLiveAgentPaused
                            ? "Listening..."
                            : isLiveAgentPaused
                            ? "Resume"
                            : "Ask Questions"}
                        </span>
                        <p className="text-sm font-bold opacity-60">
                          {isLiveAgentPaused
                            ? "Voice Guide Paused"
                            : "Talk to the Story Guide"}
                        </p>
                      </div>
                    </button>

                    {/* Stop button for voice guide - only show when active */}
                    {isLiveAgentActive && (
                      <button
                        onClick={() => {
                          cleanupLiveAgent();
                          announceToScreenReader(
                            "Voice guide stopped.",
                            "assertive"
                          );
                        }}
                        className={`absolute -top-3 -right-3 w-12 h-12 rounded-full flex items-center justify-center transition-all shadow-lg focus:outline-none focus:ring-2 focus:ring-red-400 ${
                          highContrastMode
                            ? "bg-red-500 text-white hover:bg-red-400"
                            : "bg-red-500 text-white hover:bg-red-400"
                        }`}
                        aria-label="Stop voice guide completely"
                      >
                        <svg
                          className="w-6 h-6"
                          fill="currentColor"
                          viewBox="0 0 24 24"
                        >
                          <rect x="6" y="6" width="12" height="12" />
                        </svg>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Subtitle Display with Character Voice Indicator */}
            {(isDramatizedPlaying || isDramatizedPaused) && currentSubtitle && (
              <div
                className={`w-full p-6 rounded-[2rem] animate-in fade-in duration-300 border-4 ${
                  highContrastMode
                    ? "bg-black border-yellow-400"
                    : "bg-slate-900/90 border-purple-500/30"
                }`}
                role="region"
                aria-label="Current dialogue and speaker"
                aria-live="polite"
              >
                <div className="flex flex-col items-center gap-4">
                  <AudioVisualizer analyser={analyserRef.current} />
                  <div className="w-full text-center">
                    {/* Paused indicator */}
                    {isDramatizedPaused && (
                      <div
                        className={`inline-block px-6 py-2 rounded-full mb-4 ${
                          highContrastMode
                            ? "bg-orange-400 text-black"
                            : "bg-orange-500/80 text-white"
                        }`}
                      >
                        <span className="font-bold uppercase tracking-wider">
                          ⏸ Paused - Press Space to Resume
                        </span>
                      </div>
                    )}
                    {/* Speaker indicator with voice info */}
                    <div
                      className={`inline-flex items-center gap-3 px-6 py-3 rounded-full mb-4 ${
                        currentSubtitle.speaker
                          .toLowerCase()
                          .includes("narrator")
                          ? highContrastMode
                            ? "bg-green-400 text-black"
                            : "bg-green-600/40"
                          : highContrastMode
                          ? "bg-yellow-400 text-black"
                          : "bg-purple-600/40"
                      }`}
                    >
                      <span className="text-2xl" aria-hidden="true">
                        {currentSubtitle.speaker
                          .toLowerCase()
                          .includes("narrator")
                          ? "📖"
                          : "🎭"}
                      </span>
                      <div className="text-left">
                        <span
                          className={`font-black text-xl uppercase tracking-wider block ${
                            highContrastMode
                              ? "text-black"
                              : currentSubtitle.speaker
                                  .toLowerCase()
                                  .includes("narrator")
                              ? "text-green-300"
                              : "text-purple-300"
                          }`}
                        >
                          {currentSubtitle.speaker}
                        </span>
                        {characterVoiceMap.get(currentSubtitle.speaker) && (
                          <span
                            className={`text-xs font-medium ${
                              highContrastMode
                                ? "text-gray-700"
                                : "text-gray-400"
                            }`}
                            aria-hidden="true"
                          >
                            Voice:{" "}
                            {characterVoiceMap.get(currentSubtitle.speaker)}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Dialogue text - large and clear for readability */}
                    <p
                      className={`text-2xl md:text-3xl font-medium leading-relaxed max-w-3xl mx-auto ${
                        highContrastMode ? "text-white" : "text-white"
                      }`}
                    >
                      "{currentSubtitle.text}"
                    </p>

                    {/* Progress indicator */}
                    <div className="mt-6 flex flex-col items-center gap-2">
                      <div
                        className={`w-full max-w-md h-2 rounded-full overflow-hidden ${
                          highContrastMode ? "bg-gray-700" : "bg-slate-700"
                        }`}
                        role="progressbar"
                        aria-valuenow={subtitleIndex + 1}
                        aria-valuemin={1}
                        aria-valuemax={
                          processingData?.dramatizedScript.length || 1
                        }
                      >
                        <div
                          className={`h-full transition-all duration-500 ${
                            highContrastMode ? "bg-yellow-400" : "bg-purple-500"
                          }`}
                          style={{
                            width: `${
                              ((subtitleIndex + 1) /
                                (processingData?.dramatizedScript.length ||
                                  1)) *
                              100
                            }%`,
                          }}
                        />
                      </div>
                      <span
                        className={`text-sm font-bold ${
                          highContrastMode ? "text-gray-300" : "text-slate-500"
                        }`}
                        aria-label={`Line ${subtitleIndex + 1} of ${
                          processingData?.dramatizedScript.length || 0
                        }`}
                      >
                        {subtitleIndex + 1} /{" "}
                        {processingData?.dramatizedScript.length || 0} lines
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {isLiveAgentActive && (
              <div
                className={`w-full p-8 rounded-[3rem] animate-in slide-in-from-top-6 duration-500 border-4 ${
                  highContrastMode
                    ? "bg-black border-green-400"
                    : "bg-slate-900 border-green-500/20"
                }`}
                role="log"
                aria-label="Conversation with story guide"
                aria-live="polite"
              >
                <div className="flex flex-col items-center gap-8">
                  <AudioVisualizer analyser={analyserRef.current} />
                  <div
                    className="w-full space-y-4"
                    role="list"
                    aria-label="Chat messages"
                  >
                    {transcriptionHistory.map((line, i) => (
                      <div
                        key={i}
                        className={`flex ${
                          line.startsWith("You:")
                            ? "justify-end"
                            : "justify-start"
                        }`}
                        role="listitem"
                      >
                        <div
                          className={`max-w-[80%] p-5 rounded-3xl text-lg font-bold ${
                            line.startsWith("You:")
                              ? highContrastMode
                                ? "bg-gray-800 text-white border-2 border-yellow-400"
                                : "bg-slate-800 text-white border-2 border-slate-700"
                              : highContrastMode
                              ? "bg-green-400 text-black"
                              : "bg-green-500 text-slate-950 shadow-xl"
                          }`}
                          aria-label={line}
                        >
                          <span className="sr-only">
                            {line.startsWith("You:")
                              ? "You said: "
                              : "Story guide says: "}
                          </span>
                          {line.replace(/^(You:|Agent:)\s*/, "")}
                        </div>
                      </div>
                    ))}
                    {transcriptionHistory.length === 0 && (
                      <div
                        className={`text-center py-10 italic font-black text-2xl uppercase tracking-tighter ${
                          highContrastMode ? "text-gray-400" : "opacity-30"
                        }`}
                        role="status"
                      >
                        Ask about characters or what happened
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            <div className="flex justify-center pt-6">
              <button
                onClick={() => {
                  handleReset();
                  announceToScreenReader(
                    "Returning to home screen. Ready to upload a new story.",
                    "polite"
                  );
                }}
                className={`px-8 py-4 rounded-2xl font-bold transition-all flex items-center gap-3 border min-h-[56px] focus:outline-none focus:ring-4 focus:ring-purple-400 focus:ring-offset-2 ${
                  highContrastMode
                    ? "bg-gray-900 hover:bg-gray-800 text-yellow-400 border-yellow-400 focus:ring-offset-black"
                    : "bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-white border-slate-800 focus:ring-offset-slate-950"
                }`}
                aria-label="Go back to upload a different story"
              >
                <svg
                  className="w-5 h-5"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  aria-hidden="true"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={2.5}
                    d="M10 19l-7-7m0 0l7-7m-7 7h18"
                  />
                </svg>
                Read another story
              </button>
            </div>
          </div>
        )}
      </main>

      <footer
        className={`mt-auto py-8 text-center font-bold uppercase text-[10px] tracking-[0.2em] ${
          highContrastMode ? "text-gray-400" : "text-slate-600"
        }`}
        role="contentinfo"
      >
        <p>Accessible Story Engine &bull; PDF & Image Support Active</p>
        <p className="mt-2">
          <span className="sr-only">Keyboard shortcuts: </span>
          Press Space or Enter to activate buttons. Use Tab to navigate.
        </p>
      </footer>
    </div>
  );
};

export default App;
