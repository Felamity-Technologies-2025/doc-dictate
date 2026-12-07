import { useState, useRef, useCallback, useEffect } from 'react';
import type { Editor } from '@tiptap/react';
import { DictationSettings, DictationStatus } from '../types';
import { formatSpokenPunctuation } from '../utils/punctuation';
import {
  SarvamSpeechManager,
  SarvamLiveSpeechManager,
  AudioLevelAnalyzer,
} from '../services/speechRecognition';

export function useDictation(editor: Editor | null) {
  const [settings, setSettings] = useState<DictationSettings>({
    language: 'en-IN',
    sttModel: '',
    autoPunctuation: true,
    continuous: true,
  });

  const [status, setStatus] = useState<DictationStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [interimText, setInterimText] = useState<string>('');
  const [audioLevel, setAudioLevel] = useState<number>(0);

  const mediaStreamRef = useRef<MediaStream | null>(null);
  const levelAnalyzerRef = useRef<AudioLevelAnalyzer | null>(null);
  const speechManagerRef = useRef<SarvamSpeechManager | SarvamLiveSpeechManager | null>(null);

  // Cleanup helper
  const stopAudioStreams = useCallback(() => {
    if (levelAnalyzerRef.current) {
      levelAnalyzerRef.current.stop();
      levelAnalyzerRef.current = null;
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((track) => track.stop());
      mediaStreamRef.current = null;
    }
    setAudioLevel(0);
  }, []);

  // Insert finalized text into editor safely using Tiptap transaction
  const insertRecognizedText = useCallback(
    (rawText: string) => {
      if (!rawText.trim() || !editor) return;

      const formatted = settings.autoPunctuation
        ? formatSpokenPunctuation(rawText.trim())
        : rawText.trim();

      // Ensure a space before the inserted text if needed
      editor.commands.insertContent(`${formatted} `);
    },
    [editor, settings.autoPunctuation]
  );

  // Stop dictation
  const stopDictation = useCallback(() => {
    if (speechManagerRef.current) {
      speechManagerRef.current.stop();
      speechManagerRef.current = null;
    }

    stopAudioStreams();
    setInterimText('');
    setStatus('idle');
  }, [stopAudioStreams]);

  // Start dictation
  const startDictation = useCallback(async () => {
    setErrorMessage(null);
    setStatus('requesting-permission');

    try {
      // 1. Request microphone permission
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      mediaStreamRef.current = stream;

      // 2. Start audio visualizer level analyzer
      const analyzer = new AudioLevelAnalyzer();
      levelAnalyzerRef.current = analyzer;
      analyzer.start(stream, (level) => {
        setAudioLevel(level);
      });

      // 3. Start Sarvam Saaras speech-to-text (through RAGSUITE): live streaming, falling back
      //    to pause-based clips if streaming is unavailable (e.g. no quota for the live model)
      const onFinal = (finalTranscript: string) => {
        insertRecognizedText(finalTranscript);
        setInterimText('');
      };
      const onInterim = (interimTranscript: string) => setInterimText(interimTranscript);
      // Keep recording after a failed clip; the user can stop with the mic button
      const onError = (err: string) => setErrorMessage(err);
      const onState = (isListening: boolean) => setStatus(isListening ? 'listening' : 'idle');

      const startClipFallback = () => {
        const fallback = new SarvamSpeechManager(onFinal, onInterim, onError, onState);
        speechManagerRef.current = fallback;
        fallback.start(stream, settings.language, settings.sttModel);
      };

      const live = new SarvamLiveSpeechManager(onFinal, onInterim, onError, onState, (reason) => {
        console.warn('Live transcription unavailable, using pause-based mode:', reason);
        if (speechManagerRef.current === live && mediaStreamRef.current === stream) startClipFallback();
      });
      speechManagerRef.current = live;
      await live.start(stream, settings.language, settings.sttModel);
    } catch (err: unknown) {
      stopAudioStreams();
      setStatus('error');
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('Permission denied') || msg.includes('not-allowed')) {
        setErrorMessage(
          'Microphone permission denied. Please allow microphone access in your browser or iframe permissions to dictate.'
        );
      } else {
        setErrorMessage(`Microphone error: ${msg}`);
      }
    }
  }, [settings, insertRecognizedText, stopAudioStreams]);

  // Toggle dictation
  const toggleDictation = useCallback(() => {
    if (status === 'listening' || status === 'requesting-permission') {
      stopDictation();
    } else {
      startDictation();
    }
  }, [status, startDictation, stopDictation]);

  // Clean up on unmount
  useEffect(() => {
    return () => {
      stopDictation();
    };
  }, [stopDictation]);

  return {
    status,
    settings,
    setSettings,
    errorMessage,
    setErrorMessage,
    interimText,
    audioLevel,
    isListening: status === 'listening',
    toggleDictation,
    startDictation,
    stopDictation,
  };
}
