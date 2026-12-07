import React, { useEffect, useState } from 'react';
import {
  ChevronDown,
  FileText,
  ChevronRight,
  Settings as SettingsIcon,
  Check,
  CloudUpload,
  AlertCircle,
  Download,
  Plus,
  LayoutTemplate,
  FileDown,
  Loader2,
  Mic,
} from 'lucide-react';
import { AIModel, DictationSettings, DictationStatus, ExportFormat } from '../../types';
import { SUPPORTED_LANGUAGES } from '../../utils/punctuation';
import { ApiService } from '../../services/api';

function formatSeconds(seconds: number): string {
  if (seconds >= 3600) return `${(seconds / 3600).toFixed(seconds % 3600 ? 1 : 0)} h left`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)} min left`;
  return `${seconds} s left`;
}

interface RagsuiteTopBarProps {
  documentTitle: string;
  onUpdateTitle: (title: string) => void;
  saveStatus: 'saved' | 'saving' | 'unsaved' | 'failed';
  onManualSave: () => void;
  onNewDocument?: () => void;
  dictationSettings: DictationSettings;
  onOpenDictationSettings: () => void;
  onOpenDocuments: () => void;
  onOpenTemplates: () => void;
  onExportDocument: (format: ExportFormat) => void;
  exportingFormat: ExportFormat | null;
  hasDocumentContent: boolean;
  onUpdateDictationLanguage: (language: string) => void;
  onUpdateDictationModel: (modelId: string) => void;
  dictationStatus: DictationStatus;
  onToggleDictation: () => void;
}

export const RagsuiteTopBar: React.FC<RagsuiteTopBarProps> = ({
  documentTitle,
  onUpdateTitle,
  saveStatus,
  onManualSave,
  onNewDocument,
  dictationSettings,
  onOpenDictationSettings,
  onOpenDocuments,
  onOpenTemplates,
  onExportDocument,
  exportingFormat,
  hasDocumentContent,
  onUpdateDictationLanguage,
  onUpdateDictationModel,
  dictationStatus,
  onToggleDictation,
}) => {
  const [downloadMenuOpen, setDownloadMenuOpen] = useState(false);
  const [dictationMenuOpen, setDictationMenuOpen] = useState(false);
  const [speechModels, setSpeechModels] = useState<AIModel[] | null>(null);
  const [speechModelsError, setSpeechModelsError] = useState<string | null>(null);
  const isRecording = dictationStatus === 'listening';

  // Refresh the speech-to-text model list (and remaining quota) each time the menu opens
  useEffect(() => {
    if (!dictationMenuOpen) return;
    let cancelled = false;
    setSpeechModelsError(null);
    ApiService.getSpeechModels()
      .then((models) => !cancelled && setSpeechModels(models))
      .catch((e) => !cancelled && setSpeechModelsError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [dictationMenuOpen]);
  const isRequesting = dictationStatus === 'requesting-permission';
  const currentLang =
    SUPPORTED_LANGUAGES.find((language) => language.code === dictationSettings.language) ??
    SUPPORTED_LANGUAGES[0];

  return (
    <header className="min-h-14 bg-[#0b101e] border-b border-[#19243a] px-2.5 sm:px-4 py-2 flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-2 sm:gap-x-3 gap-y-2 select-none shrink-0 z-30">
      {/* Left Action Pills (icon-only on small screens) */}
      <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
        {/* New Document Button */}
        {onNewDocument && (
          <button
            onClick={onNewDocument}
            className="bg-[#2563eb] hover:bg-[#1d4ed8] text-white rounded-lg px-2.5 sm:px-3 py-1.5 text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors shadow-xs"
            title="Create New Document (Ctrl+N)"
          >
            <Plus className="w-4 h-4 md:w-3.5 md:h-3.5" />
            <span className="hidden md:inline">New Document</span>
          </button>
        )}

        {/* File Viewer > Pill */}
        <button
          onClick={onOpenDocuments}
          className="bg-[#162035] hover:bg-[#1a2842] border border-[#23334d] text-neutral-200 hover:text-white rounded-lg px-2.5 sm:px-3 py-1.5 text-xs font-normal flex items-center gap-2 cursor-pointer transition-colors shadow-xs"
          title="File Viewer"
        >
          <FileText className="w-4 h-4 text-neutral-400" />
          <span className="hidden lg:inline">File Viewer</span>
          <ChevronRight className="w-3.5 h-3.5 text-neutral-400 hidden lg:block" />
        </button>

        {/* Reusable PDF Templates */}
        <button
          onClick={onOpenTemplates}
          className="bg-[#162035] hover:bg-[#1a2842] border border-[#23334d] text-neutral-200 hover:text-white rounded-lg px-2.5 sm:px-3 py-1.5 text-xs font-normal flex items-center gap-2 cursor-pointer transition-colors shadow-xs"
          title="Upload PDF or DOCX templates and create documents from them"
        >
          {/* <LayoutTemplate className="w-4 h-4 text-blue-400" /> */}
          <FileText className="w-4 h-4 text-blue-400 shrink-0 mt-0.5" />
          <span className="hidden lg:inline">Templates</span>
        </button>
      </div>

      {/* Document Title: its own full-width row on phones, fills the middle from sm up */}
      <div className="order-last sm:order-none basis-full sm:basis-auto flex-1 min-w-0 flex items-center gap-2">
        <input
          type="text"
          value={documentTitle}
          onChange={(e) => onUpdateTitle(e.target.value)}
          className="bg-[#121929] hover:bg-[#162035] focus:bg-[#162035] border border-transparent focus:border-[#2b3c5a] rounded-lg px-2.5 py-1 text-xs font-medium text-white focus:outline-none flex-1 sm:flex-none w-full sm:w-52 min-w-0 transition-colors truncate"
          title="Click to rename document"
        />

        {/* Save Status Badge */}
        <div className="flex items-center gap-1.5 text-[11px] shrink-0">
          {saveStatus === 'saved' && (
            <span className="flex items-center gap-1 text-emerald-400 bg-emerald-950/40 border border-emerald-800/40 px-2 py-0.5 rounded-full text-[10px]">
              <Check className="w-3 h-3" />
              <span className="hidden md:inline">Saved</span>
            </span>
          )}
          {saveStatus === 'saving' && (
            <span className="flex items-center gap-1 text-blue-400 bg-blue-950/40 border border-blue-800/40 px-2 py-0.5 rounded-full text-[10px] animate-pulse">
              <CloudUpload className="w-3 h-3" />
              <span className="hidden md:inline">Saving...</span>
            </span>
          )}
          {saveStatus === 'unsaved' && (
            <span className="flex items-center gap-1 text-amber-400 bg-amber-950/40 border border-amber-800/40 px-2 py-0.5 rounded-full text-[10px]">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400"></span>
              <span className="hidden md:inline">Unsaved</span>
            </span>
          )}
          {saveStatus === 'failed' && (
            <span className="flex items-center gap-1 text-red-400 bg-red-950/40 border border-red-800/40 px-2 py-0.5 rounded-full text-[10px]">
              <AlertCircle className="w-3 h-3" />
              <span className="hidden md:inline">Save error</span>
            </span>
          )}
        </div>
      </div>

      {/* Right Action Buttons */}
      <div className="flex items-center gap-0.5 sm:gap-2 shrink-0">
        {/* Settings Gear Icon */}
        <button
          onClick={onOpenDictationSettings}
          className="p-2 text-[#8da0bd] hover:text-white hover:bg-[#162035] rounded-lg transition-colors cursor-pointer"
          title="Settings & Dictation Configuration"
        >
          <SettingsIcon className="w-4 h-4" />
        </button>

        {/* Primary Dictation Control */}
        <div className="relative flex items-center">
          <div
            className={`flex items-stretch rounded-lg border transition-all ${
              isRecording
                ? 'bg-red-500/20 border-red-500/60 ring-2 ring-red-500/30'
                : 'bg-[#18233a] hover:bg-[#1e2b47] border-[#253552]'
            }`}
          >
            <button
              onClick={onToggleDictation}
              disabled={isRequesting}
              className={`flex items-center gap-2 px-2.5 sm:px-3 py-1.5 text-xs font-semibold cursor-pointer transition-colors disabled:opacity-60 ${
                isRecording
                  ? 'text-red-400'
                  : 'text-white hover:text-blue-400'
              }`}
              title={isRecording ? 'Click to stop dictating' : 'Click to start voice dictation'}
            >
              <Mic
                className={`w-4 h-4 ${
                  isRecording
                    ? 'text-red-500 animate-pulse scale-110'
                    : 'text-blue-400'
                }`}
              />
              <span>
                {isRecording
                  ? 'Recording...'
                  : isRequesting
                  ? 'Starting...'
                  : 'Dictate'}
              </span>
            </button>
            <button
              onClick={() => setDictationMenuOpen(!dictationMenuOpen)}
              className="px-1.5 border-l border-[#253552] text-neutral-400 hover:text-white hover:bg-[#202f4e] cursor-pointer flex items-center justify-center transition-colors rounded-r-lg"
              title="Dictation options"
              aria-haspopup="menu"
              aria-expanded={dictationMenuOpen}
            >
              <ChevronDown className="w-3.5 h-3.5" />
            </button>
          </div>

          {dictationMenuOpen && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setDictationMenuOpen(false)} />
              <div className="absolute right-0 top-full mt-1.5 w-64 max-w-[calc(100vw-1.5rem)] bg-[#121929] border border-[#23334d] rounded-lg shadow-2xl py-1.5 z-40 text-xs text-neutral-200">
                <div className="px-3 py-1 border-b border-[#1e2c47] flex items-center justify-between text-neutral-400">
                  <span className="font-semibold text-white">Voice Dictation</span>
                  <span className="text-[10px] text-blue-400 uppercase font-mono">
                    Sarvam
                  </span>
                </div>
                <div className="px-3 py-1.5 text-[10px] font-semibold text-neutral-400 uppercase tracking-wider">
                  Speech Model
                </div>
                <div className="max-h-40 overflow-y-auto border-b border-[#1e2c47] pb-1 mb-1">
                  {speechModelsError ? (
                    <div className="px-3 py-1.5 text-red-400">{speechModelsError}</div>
                  ) : speechModels === null ? (
                    <div className="px-3 py-1.5 text-neutral-400 flex items-center gap-1.5">
                      <Loader2 className="w-3 h-3 animate-spin" /> Loading models...
                    </div>
                  ) : speechModels.length === 0 ? (
                    <div className="px-3 py-1.5 text-neutral-400">No speech-to-text models in RAGSUITE</div>
                  ) : (
                    [{ model_id: '', model_name: 'Automatic', seconds_remaining: undefined, exceeded: false } as Partial<AIModel>, ...speechModels].map((model) => {
                      const selected = (dictationSettings.sttModel || '') === model.model_id;
                      const noQuota = model.model_id !== '' && (model.exceeded || (model.seconds_remaining ?? 0) <= 0);
                      return (
                        <button
                          key={model.model_id || 'auto'}
                          disabled={noQuota}
                          onClick={() => {
                            onUpdateDictationModel(model.model_id || '');
                            setDictationMenuOpen(false);
                          }}
                          className={`w-full px-3 py-1.5 flex items-center justify-between gap-2 hover:bg-[#1a2842] text-left transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent ${
                            selected ? 'text-blue-400 bg-blue-950/40 font-medium' : 'text-neutral-300'
                          }`}
                          title={model.model_id ? model.model_id : 'Uses the RAGSUITE speech-to-text model with the most time left that can stream live; falls back to pause-based dictation'}
                        >
                          <span className="truncate">{model.model_name}</span>
                          <span className="flex items-center gap-1.5 shrink-0">
                            {model.model_id && (
                              <span className={`text-[10px] ${noQuota ? 'text-red-400' : 'text-neutral-500'}`}>
                                {noQuota ? 'No quota' : formatSeconds(model.seconds_remaining ?? 0)}
                              </span>
                            )}
                            {selected && <Check className="w-3.5 h-3.5 text-blue-400" />}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
                <div className="px-3 py-1.5 text-[10px] font-semibold text-neutral-400 uppercase tracking-wider">
                  Language ({currentLang.label})
                </div>
                <div className="max-h-36 overflow-y-auto">
                  {SUPPORTED_LANGUAGES.map((language) => (
                    <button
                      key={language.code}
                      onClick={() => {
                        onUpdateDictationLanguage(language.code);
                        setDictationMenuOpen(false);
                      }}
                      className={`w-full px-3 py-1.5 flex items-center justify-between hover:bg-[#1a2842] text-left transition-colors ${
                        dictationSettings.language === language.code
                          ? 'text-blue-400 bg-blue-950/40 font-medium'
                          : 'text-neutral-300'
                      }`}
                    >
                      <span>
                        {language.flag} {language.label}
                      </span>
                      {dictationSettings.language === language.code && (
                        <Check className="w-3.5 h-3.5 text-blue-400" />
                      )}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>

        {/* Download Menu */}
        <div className="relative">
          <button
            onClick={() => setDownloadMenuOpen(!downloadMenuOpen)}
            disabled={!!exportingFormat || !hasDocumentContent}
            className="bg-[#162035] hover:bg-[#1a2842] border border-[#23334d] text-white rounded-lg px-2.5 sm:px-3 py-1.5 text-xs font-medium flex items-center gap-1.5 cursor-pointer transition-colors disabled:opacity-60 disabled:cursor-not-allowed"
            title={hasDocumentContent ? 'Download or export document' : 'Add content before downloading'}
          >
            {exportingFormat ? (
              <Loader2 className="w-3.5 h-3.5 text-blue-400 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5 text-blue-400" />
            )}
            <span>Download</span>
            <ChevronDown className="w-3 h-3 text-neutral-400" />
          </button>

          {downloadMenuOpen && hasDocumentContent && (
            <>
              <div className="fixed inset-0 z-30" onClick={() => setDownloadMenuOpen(false)} />
              <div className="absolute right-0 top-full mt-1.5 w-52 bg-[#121929] border border-[#23334d] text-neutral-200 rounded-lg shadow-2xl py-1.5 z-40 text-xs">
                {(['docx', 'pdf'] as ExportFormat[]).map((format) => (
                  <button
                    key={format}
                    disabled={!!exportingFormat}
                    onClick={() => {
                      onExportDocument(format);
                      setDownloadMenuOpen(false);
                    }}
                    className="w-full px-3 py-2 flex items-center gap-2 hover:bg-[#1a2842] transition-colors text-left disabled:opacity-60"
                  >
                    <FileDown className="w-3.5 h-3.5 text-blue-400" />
                    <span>Download as {format.toUpperCase()} (.{format})</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </header>
  );
};
