import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  Send,
  Square,
  Mic,
  MicOff,
  Plus,
  Copy,
  RefreshCw,
  FileDown,
  Image as ImageIcon,
  Check,
  Terminal,
  Trash2,
  Radio,
  Command,
  Volume2,
  VolumeX,
  Pencil,
  ArrowDown,
  AlertTriangle,
  PanelRightClose,
  PanelRightOpen,
  Loader2,
  CornerDownRight,
  ExternalLink,
  X,
  Bug,
  BookOpen,
  FileCode2,
  Database,
  Brain,
  ChevronDown,
  ChevronRight,
  Paperclip
} from 'lucide-react';
import { ChatMessage, JarvisSettings, MemoryStore, SystemStats } from '../types';
import { QUICK_SLASH_COMMANDS, QuickSlashCommand } from '../services/jarvisBrain';
import { DictationService, SpeechService } from '../services/speech';
import { sfx } from '../services/soundEffects';
import { ArcReactor } from './ArcReactor';
import { JarvisHudCore } from './JarvisHudCore';
import { MarkdownRenderer } from './MarkdownRenderer';
import {
  filterChatModels,
  findModelDescriptor,
  formatModelOptionLabel,
  getModelOptionBadge
} from '../utils/modelOptions';
import {
  isEmbeddingOrNonChatModel,
  resolveTierNumCtx,
  supportsThinkingModel
} from '../utils/hardwareTier';
import { formatWelcomeStatus, resolveHudEngineState } from '../utils/hudGeometry';
import {
  MANAGE_MODELS_SELECT_VALUE,
  STARTER_PROMPTS,
  StarterPromptChip
} from '../utils/modelManager';

interface ChatMessageItemProps {
  message: ChatMessage;
  isLatestAssist: boolean;
  isStreamingMessage: boolean;
  isAnyStreaming: boolean;
  resolvedModel: string;
  activeProvider: SystemStats['activeProvider'];
  isCopied: boolean;
  isSpeaking: boolean;
  isEditing: boolean;
  editingText: string;
  onChangeEditingText: (val: string) => void;
  onCancelEdit: () => void;
  onCommitEdit: () => void;
  onStartEdit: (msg: ChatMessage) => void;
  onCopy: (content: string, id: string) => void;
  onSpeak: (msg: ChatMessage) => void;
  onRegenerate: () => void;
  onContinue: (messageId: string) => void;
  onRetryNoThink: (messageId: string) => void;
}

const PreTtftModelLoader: React.FC<{
  model: string;
  provider?: 'ollama' | 'gemini' | 'command';
  activeProvider: SystemStats['activeProvider'];
}> = ({ model, provider, activeProvider }) => {
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [model, provider]);

  const isCloud = provider === 'gemini' || (!provider && activeProvider === 'gemini');
  const statusLabel = isCloud
    ? `Querying ${model}...`
    : `Loading ${model} into VRAM...`;

  return (
    <div
      data-testid="pre-ttft-loader"
      className="flex flex-wrap items-center gap-2.5 text-xs text-zinc-300 font-mono"
    >
      <Loader2 size={14} className="text-orange-400 animate-spin shrink-0" />
      <span>{statusLabel}</span>
      {elapsedSec > 0 && (
        <span className="text-zinc-500 tabular-nums">{elapsedSec}s</span>
      )}
    </div>
  );
};

const ChatMessageItem = React.memo<ChatMessageItemProps>(
  ({
    message: m,
    isLatestAssist,
    isStreamingMessage,
    isAnyStreaming,
    resolvedModel,
    activeProvider,
    isCopied,
    isSpeaking,
    isEditing,
    editingText,
    onChangeEditingText,
    onCancelEdit,
    onCommitEdit,
    onStartEdit,
    onCopy,
    onSpeak,
    onRegenerate,
    onContinue,
    onRetryNoThink
  }) => {
    const isUser = m.role === 'user';
    const [userToggledThinking, setUserToggledThinking] = useState<boolean | null>(null);
    const hasThinking = !isUser && typeof m.thinking === 'string' && m.thinking.trim().length > 0;
    const isThinkingPhase = Boolean(isStreamingMessage && hasThinking && !m.content);
    const isThinkingExpanded =
      userToggledThinking !== null ? userToggledThinking : isThinkingPhase;

    return (
      <div className={`group flex flex-col ${isUser ? 'items-end' : 'items-start'}`}>
        {/* Unboxed Metadata Header (Zero Pills) */}
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-zinc-500 mb-1.5 px-1">
          <span className="font-semibold text-zinc-300">
            {isUser ? 'You' : 'J.A.R.V.I.S'}
          </span>
          {!isUser && m.model && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-orange-400">{m.model}</span>
            </>
          )}
          {!isUser && typeof m.ttftMs === 'number' && m.ttftMs > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums text-zinc-400">{m.ttftMs}ms</span>
            </>
          )}
          {!isUser && typeof m.tokensPerSec === 'number' && m.tokensPerSec > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums text-zinc-400">
                {m.tokensPerSec} tok/s
              </span>
            </>
          )}
          {!isUser && m.stoppedByUser && !isStreamingMessage && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-orange-400/80">Stopped</span>
            </>
          )}
          <span aria-hidden="true">·</span>
          <span className="font-mono tabular-nums">{m.timestamp}</span>
        </div>

        {/* Message Bubble / Card */}
        <div
          className={`rounded-2xl px-4 py-3.5 border ${
            isUser
              ? 'max-w-2xl bg-orange-500/10 border-orange-500/35 text-zinc-100'
              : m.isError
              ? 'w-full bg-rose-500/10 border-rose-500/35 text-rose-200'
              : 'w-full bg-[#111115]/95 border-zinc-800/90 text-zinc-200 backdrop-blur-xs'
          }`}
        >
          {isUser ? (
            isEditing ? (
              <div className="space-y-2.5 min-w-[260px] sm:min-w-[380px]">
                <textarea
                  value={editingText}
                  onChange={(e) => onChangeEditingText(e.target.value)}
                  rows={3}
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      onCommitEdit();
                    } else if (e.key === 'Escape') {
                      onCancelEdit();
                    }
                  }}
                  className="w-full bg-[#070709] border border-zinc-700 focus:border-orange-500 rounded-xl p-2.5 text-sm text-zinc-100 focus:outline-none resize-y"
                />
                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={onCancelEdit}
                    className="px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 text-zinc-300 text-xs font-medium transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={onCommitEdit}
                    disabled={!editingText.trim() || isAnyStreaming}
                    className="px-3 py-1.5 rounded-lg bg-orange-500 hover:bg-orange-400 disabled:opacity-40 text-black text-xs font-semibold transition-colors"
                  >
                    Save & Resend
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-1.5">
                {m.hasImage && (
                  <div className="inline-flex items-center gap-1.5 text-[11px] font-mono text-orange-300/90">
                    <ImageIcon size={12} />
                    <span>Image attached</span>
                  </div>
                )}
                <p className="text-sm leading-relaxed whitespace-pre-wrap break-words">
                  {m.content}
                </p>
              </div>
            )
          ) : m.isError ? (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-2.5 text-xs leading-relaxed">
                <AlertTriangle size={15} className="text-rose-400 shrink-0 mt-0.5" />
                <span>{m.content}</span>
              </div>
              <button
                type="button"
                onClick={onRegenerate}
                disabled={isAnyStreaming}
                className="px-3 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-500/40 text-rose-200 text-xs font-semibold flex items-center gap-1.5 self-start sm:self-center shrink-0 transition-colors"
              >
                <RefreshCw size={12} />
                <span>Retry</span>
              </button>
            </div>
          ) : !m.content && !hasThinking && isStreamingMessage ? (
            <PreTtftModelLoader
              model={m.model || resolvedModel}
              provider={m.provider}
              activeProvider={activeProvider}
            />
          ) : (
            <div className="space-y-3">
              {hasThinking && (
                <div
                  data-testid="thinking-accordion"
                  className="rounded-xl bg-[#0A0A0E] border border-zinc-800/80 overflow-hidden"
                >
                  <button
                    type="button"
                    aria-expanded={isThinkingExpanded}
                    onClick={() => setUserToggledThinking(!isThinkingExpanded)}
                    className="w-full flex items-center justify-between gap-2 px-3 py-2 text-xs text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900/50 transition-colors text-left"
                  >
                    <span className="flex items-center gap-2 font-mono">
                      {isThinkingPhase ? (
                        <Loader2 size={13} className="text-orange-400 animate-spin shrink-0" />
                      ) : (
                        <Brain size={13} className="text-orange-400 shrink-0" />
                      )}
                      <span className={isThinkingPhase ? 'text-orange-300' : 'text-zinc-300'}>
                        {isThinkingPhase ? 'Thinking...' : 'Thought Process'}
                      </span>
                    </span>
                    <span className="text-zinc-500 shrink-0">
                      {isThinkingExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    </span>
                  </button>
                  {isThinkingExpanded && (
                    <div className="px-3 pb-3 pt-1.5 border-t border-zinc-800/70 text-xs font-mono text-zinc-400 whitespace-pre-wrap break-words leading-relaxed max-h-64 overflow-y-auto">
                      {m.thinking}
                    </div>
                  )}
                </div>
              )}

              {m.content ? (
                <MarkdownRenderer
                  content={m.content}
                  messageId={m.id}
                  isStreaming={isStreamingMessage}
                />
              ) : isStreamingMessage ? (
                <div className="flex items-center gap-2 text-xs font-mono text-zinc-400">
                  <Loader2 size={13} className="text-orange-400 animate-spin shrink-0" />
                  <span>Synthesizing final response...</span>
                </div>
              ) : m.doneReason === 'length' ? (
                <div
                  data-testid="empty-thought-limit-notice"
                  className="text-xs italic text-amber-300/90 bg-amber-500/10 border border-amber-500/25 rounded-lg px-3 py-2"
                >
                  Reasoning hit token limit before final answer.
                </div>
              ) : null}
            </div>
          )}
        </div>

        {/* Continue Generating / Retry No-Think Button when Truncated by Length */}
        {!isUser && !m.isError && !isStreamingMessage && m.doneReason === 'length' && (
          <div className="mt-2 px-1">
            {!m.content.trim() ? (
              <button
                type="button"
                onClick={() => onRetryNoThink(m.id)}
                disabled={isAnyStreaming}
                className="px-3 py-1.5 rounded-lg bg-orange-500/10 hover:bg-orange-500/20 border border-orange-500/35 hover:border-orange-500/60 disabled:opacity-40 text-orange-300 text-xs font-medium inline-flex items-center gap-1.5 transition-colors"
                title="Re-run the original prompt with thinking disabled"
              >
                <RefreshCw size={13} />
                <span>Retry (Fast / No-Think)</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onContinue(m.id)}
                disabled={isAnyStreaming}
                className="px-3 py-1.5 rounded-lg bg-orange-500/10 hover:bg-orange-500/20 border border-orange-500/35 hover:border-orange-500/60 disabled:opacity-40 text-orange-300 text-xs font-medium inline-flex items-center gap-1.5 transition-colors"
                title="Continue generating from where the model left off"
              >
                <CornerDownRight size={13} />
                <span>Continue generating</span>
              </button>
            )}
          </div>
        )}

        {/* Per-Message Action Bar */}
        {!isEditing && m.content && (
          <div className="flex items-center gap-1 mt-1.5 px-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 transition-opacity">
            <button
              type="button"
              onClick={() => onCopy(m.content, m.id)}
              className="px-2 py-1 rounded-md text-[11px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900 flex items-center gap-1 transition-colors"
              title="Copy message"
            >
              {isCopied ? (
                <>
                  <Check size={12} className="text-emerald-400" />
                  <span className="text-emerald-400">Copied</span>
                </>
              ) : (
                <>
                  <Copy size={12} />
                  <span>Copy</span>
                </>
              )}
            </button>

            {isUser ? (
              <button
                type="button"
                onClick={() => onStartEdit(m)}
                disabled={isAnyStreaming}
                className="px-2 py-1 rounded-md text-[11px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900 disabled:opacity-40 flex items-center gap-1 transition-colors"
                title="Edit and resend"
              >
                <Pencil size={12} />
                <span>Edit</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => onSpeak(m)}
                  className={`px-2 py-1 rounded-md text-[11px] flex items-center gap-1 transition-colors ${
                    isSpeaking
                      ? 'text-orange-400 bg-orange-500/10'
                      : 'text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900'
                  }`}
                  title={isSpeaking ? 'Stop speaking' : 'Read aloud'}
                >
                  {isSpeaking ? (
                    <>
                      <VolumeX size={12} />
                      <span>Stop</span>
                    </>
                  ) : (
                    <>
                      <Volume2 size={12} />
                      <span>Speak</span>
                    </>
                  )}
                </button>

                {isLatestAssist && !m.isError && (
                  <button
                    type="button"
                    onClick={onRegenerate}
                    disabled={isAnyStreaming}
                    className="px-2 py-1 rounded-md text-[11px] text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900 disabled:opacity-40 flex items-center gap-1 transition-colors"
                    title="Regenerate response"
                  >
                    <RefreshCw size={12} />
                    <span>Regenerate</span>
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>
    );
  }
);

interface ChatViewProps {
  messages: ChatMessage[];
  isStreaming: boolean;
  onSendMessage: (text: string, images?: string[]) => void;
  onStopStreaming: () => void;
  onRegenerate: () => void;
  onContinueMessage: (messageId: string) => void;
  onRetryNoThink: (messageId: string) => void;
  onEditMessage: (messageId: string, newText: string) => void;
  onExportChat: () => void;
  onClearScreen: () => void;
  onOpenVision: () => void;
  onOpenCapabilities: () => void;
  onOpenModelManager: () => void;
  onRefreshOllama: () => Promise<void> | void;
  selectedModel: string;
  onSelectModel: (model: string) => void;
  settings: JarvisSettings;
  onUpdateSettings: (newSettings: JarvisSettings) => void;
  memory: MemoryStore;
  onUpdateMemory: (newMem: MemoryStore) => void;
  stats: SystemStats;
  showInspector: boolean;
  onToggleInspector: () => void;
}

export const ChatView: React.FC<ChatViewProps> = ({
  messages,
  isStreaming,
  onSendMessage,
  onStopStreaming,
  onRegenerate,
  onContinueMessage,
  onRetryNoThink,
  onEditMessage,
  onExportChat,
  onClearScreen,
  onOpenVision,
  onOpenCapabilities,
  onOpenModelManager,
  onRefreshOllama,
  selectedModel,
  onSelectModel,
  settings,
  onUpdateSettings,
  memory,
  onUpdateMemory,
  stats,
  showInspector,
  onToggleInspector
}) => {
  const [inputText, setInputText] = useState('');
  const [isListening, setIsListening] = useState(false);
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [speakingMsgId, setSpeakingMsgId] = useState<string | null>(null);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState('');
  const [quickMemKey, setQuickMemKey] = useState('');
  const [quickMemVal, setQuickMemVal] = useState('');
  const [confirmClearMemory, setConfirmClearMemory] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [isNearBottom, setIsNearBottom] = useState(true);
  const [ollamaBannerDismissed, setOllamaBannerDismissed] = useState(false);
  const [isRetryingOllama, setIsRetryingOllama] = useState(false);
  const [attachedImages, setAttachedImages] = useState<
    Array<{ name: string; base64: string; dataUrl: string }>
  >([]);

  // Input history buffer (Up/Down arrow key support)
  const [historyIndex, setHistoryIndex] = useState<number>(-1);
  const userHistoryRef = useRef<string[]>([]);

  const chatScrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const attachMenuRef = useRef<HTMLDivElement>(null);
  const imageUploadRef = useRef<HTMLInputElement>(null);

  // Auto-grow textarea smoothly up to 180px
  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, []);

  useEffect(() => {
    resizeTextarea();
  }, [inputText, resizeTextarea]);

  // Smart auto-scroll: only stick to bottom if user hasn't scrolled up to read earlier messages
  useEffect(() => {
    const el = chatScrollRef.current;
    if (!el || !isNearBottom) return;
    el.scrollTop = el.scrollHeight;
  }, [messages, isStreaming, isNearBottom]);

  // Close attach menu on outside click
  useEffect(() => {
    if (!showAttachMenu) return;
    const handleOutside = (e: MouseEvent) => {
      if (attachMenuRef.current && !attachMenuRef.current.contains(e.target as Node)) {
        setShowAttachMenu(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [showAttachMenu]);

  const handleScroll = () => {
    const el = chatScrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsNearBottom(distanceFromBottom < 80);
  };

  const scrollToLatest = () => {
    const el = chatScrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setIsNearBottom(true);
  };

  // Slash command filtering when single-line input starts with "/"
  const isSlashActive = inputText.startsWith('/') && !inputText.includes('\n');
  const filteredSlashCommands = isSlashActive
    ? QUICK_SLASH_COMMANDS.filter(
        (c) =>
          c.slash.toLowerCase().includes(inputText.toLowerCase()) ||
          c.label.toLowerCase().includes(inputText.slice(1).toLowerCase())
      )
    : [];

  useEffect(() => {
    setSlashIndex(0);
  }, [inputText]);

  const triggerQuickCommand = (cmd: QuickSlashCommand) => {
    sfx.playClick();
    if (cmd.needsArg && cmd.placeholder) {
      setInputText(cmd.placeholder);
      requestAnimationFrame(() => textareaRef.current?.focus());
    } else {
      setInputText('');
      setIsNearBottom(true);
      onSendMessage(cmd.command);
    }
  };

  const handleImageFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;

    files.slice(0, 4).forEach((file) => {
      const reader = new FileReader();
      reader.onload = (ev) => {
        const dataUrl = typeof ev.target?.result === 'string' ? ev.target.result : '';
        const commaIdx = dataUrl.indexOf(',');
        if (!dataUrl || commaIdx === -1) return;
        const base64 = dataUrl.slice(commaIdx + 1);
        setAttachedImages((prev) => [
          ...prev.slice(0, 3),
          { name: file.name, base64, dataUrl }
        ]);
      };
      reader.readAsDataURL(file);
    });
    e.target.value = '';
  };

  const handleSend = () => {
    const trimmed = inputText.trim();
    if ((!trimmed && attachedImages.length === 0) || isStreaming) return;

    sfx.playClick();
    if (trimmed) {
      userHistoryRef.current.push(trimmed);
    }
    setHistoryIndex(-1);
    setInputText('');
    const imagesToSend = attachedImages.map((img) => img.base64);
    setAttachedImages([]);
    setIsNearBottom(true);
    onSendMessage(
      trimmed || 'Analyze the attached image.',
      imagesToSend.length > 0 ? imagesToSend : undefined
    );
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Slash menu keyboard navigation
    if (isSlashActive && filteredSlashCommands.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashIndex((prev) => (prev + 1) % filteredSlashCommands.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashIndex(
          (prev) => (prev - 1 + filteredSlashCommands.length) % filteredSlashCommands.length
        );
        return;
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        triggerQuickCommand(filteredSlashCommands[slashIndex] || filteredSlashCommands[0]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setInputText('');
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
      return;
    }

    const el = e.currentTarget;
    const isAtStart = el.selectionStart === 0 && el.selectionEnd === 0;
    const isAtEnd =
      el.selectionStart === inputText.length && el.selectionEnd === inputText.length;

    if (e.key === 'ArrowUp' && isAtStart && !inputText.includes('\n')) {
      if (userHistoryRef.current.length === 0) return;
      e.preventDefault();
      const nextIdx =
        historyIndex === -1
          ? userHistoryRef.current.length - 1
          : Math.max(0, historyIndex - 1);
      setHistoryIndex(nextIdx);
      setInputText(userHistoryRef.current[nextIdx]);
    } else if (e.key === 'ArrowDown' && isAtEnd && historyIndex !== -1) {
      if (userHistoryRef.current.length === 0) return;
      e.preventDefault();
      const nextIdx = historyIndex + 1;
      if (nextIdx >= userHistoryRef.current.length) {
        setHistoryIndex(-1);
        setInputText('');
      } else {
        setHistoryIndex(nextIdx);
        setInputText(userHistoryRef.current[nextIdx]);
      }
    } else if (e.key === 'Escape' && inputText) {
      setInputText('');
      setHistoryIndex(-1);
    }
  };

  const toggleMic = () => {
    sfx.playWakeTone();
    if (isListening) {
      DictationService.stop();
      setIsListening(false);
    } else {
      const started = DictationService.start(
        (transcript, isFinal) => {
          if (isFinal && settings.handsFreeMode) {
            onSendMessage(transcript.trim());
            setInputText('');
          } else {
            setInputText((prev) => (isFinal ? (prev + ' ' + transcript).trim() : transcript));
          }
        },
        (listening) => setIsListening(listening),
        () => setIsListening(false)
      );
      if (!started) {
        setInputText('Voice recognition requires Chromium browser permissions.');
      }
    }
  };

  const handleCopyMessage = useCallback((content: string, id: string) => {
    navigator.clipboard.writeText(content).catch(() => {});
    setCopiedMsgId(id);
    setTimeout(() => setCopiedMsgId(null), 1800);
  }, []);

  const speakingMsgIdRef = useRef<string | null>(null);
  speakingMsgIdRef.current = speakingMsgId;

  const handleSpeakMessage = useCallback(
    (msg: ChatMessage) => {
      if (speakingMsgIdRef.current === msg.id) {
        SpeechService.stop();
        setSpeakingMsgId(null);
        return;
      }
      setSpeakingMsgId(msg.id);
      SpeechService.speak(msg.content, {
        voiceName: settings.preferredVoice,
        rate: settings.voiceRate,
        pitch: settings.voicePitch,
        onEnd: () => setSpeakingMsgId(null),
        onError: () => setSpeakingMsgId(null)
      });
    },
    [settings.preferredVoice, settings.voiceRate, settings.voicePitch]
  );

  const stopAllSpeech = useCallback(() => {
    SpeechService.stop();
    setSpeakingMsgId(null);
  }, []);

  const startEditMessage = useCallback((msg: ChatMessage) => {
    setEditingMsgId(msg.id);
    setEditingText(msg.content);
  }, []);

  const cancelEditMessage = useCallback(() => {
    setEditingMsgId(null);
  }, []);

  const commitEditMessage = useCallback(() => {
    if (!editingMsgId) return;
    const trimmed = editingText.trim();
    if (!trimmed || isStreaming) return;
    const targetId = editingMsgId;
    setEditingMsgId(null);
    setEditingText('');
    setIsNearBottom(true);
    onEditMessage(targetId, trimmed);
  }, [editingMsgId, editingText, isStreaming, onEditMessage]);

  const installedChatModels = filterChatModels(
    stats.installedModels,
    stats.installedModelDetails
  );
  const rawChoices =
    installedChatModels.length > 0
      ? ['auto', selectedModel, ...installedChatModels]
      : ['auto', selectedModel, settings.generalModel, settings.codingModel];
  const modelChoices = Array.from(
    new Set(
      rawChoices.filter((m) => {
        if (!m) return false;
        if (m === 'auto') return true;
        const detail = stats.installedModelDetails.find(
          (d) => d.name.toLowerCase() === m.toLowerCase()
        );
        if (detail?.isChat === false) return false;
        return !isEmbeddingOrNonChatModel(m, detail?.capabilities);
      })
    )
  );

  const activeTargetModel = selectedModel === 'auto' ? stats.resolvedModel : selectedModel;
  const activeModelDesc = findModelDescriptor(activeTargetModel, stats.installedModelDetails);
  const activeSupportsThinking =
    typeof activeModelDesc !== 'string' && typeof activeModelDesc.supportsThinking === 'boolean'
      ? activeModelDesc.supportsThinking
      : supportsThinkingModel(activeTargetModel);
  const thinkToggleActive = Boolean(settings.thinkEnabled) && activeSupportsThinking;

  const handleQuickAddMemory = (e: React.FormEvent) => {
    e.preventDefault();
    const k = quickMemKey.trim();
    const v = quickMemVal.trim();
    if (!k || !v) return;
    onUpdateMemory({ ...memory, [k]: v });
    setQuickMemKey('');
    setQuickMemVal('');
    sfx.playCommandConfirm();
  };

  const handleStarterPromptClick = (chip: StarterPromptChip) => {
    sfx.playClick();
    setInputText(chip.prompt);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        const len = chip.prompt.length;
        el.setSelectionRange(len, len);
      }
    });
  };

  const handleRetryOllama = async () => {
    sfx.playClick();
    setIsRetryingOllama(true);
    try {
      await onRefreshOllama();
    } finally {
      setIsRetryingOllama(false);
    }
  };

  const getStarterIcon = (id: string) => {
    switch (id) {
      case 'debug-code':
        return <Bug size={15} className="text-orange-400 shrink-0" />;
      case 'explain-simply':
        return <BookOpen size={15} className="text-orange-400 shrink-0" />;
      case 'quick-script':
        return <FileCode2 size={15} className="text-orange-400 shrink-0" />;
      default:
        return <Database size={15} className="text-orange-400 shrink-0" />;
    }
  };

  const lastAssistantId = [...messages].reverse().find((m) => m.role === 'assist')?.id;

  const contentMaxWidthClass = showInspector ? 'max-w-3xl' : 'max-w-5xl';

  const renderComposerCard = () => (
    <div className={`w-full ${contentMaxWidthClass} mx-auto space-y-2 relative z-20 transition-[max-width] duration-250 ease-out`}>
      {/* Keyboard-Navigable Slash-Command Autocomplete Menu */}
      {isSlashActive && filteredSlashCommands.length > 0 && (
        <div className="w-full rounded-xl bg-[#0F0F13] border border-orange-500/40 shadow-2xl overflow-hidden divide-y divide-zinc-800/80 mb-2">
          <div className="px-3.5 py-2 bg-zinc-900/80 text-[11px] font-mono text-orange-400 flex items-center justify-between">
            <span>Slash Commands</span>
            <span className="text-zinc-500">↑↓ navigate · Enter or Tab to run</span>
          </div>
          <div className="max-h-56 overflow-y-auto divide-y divide-zinc-900">
            {filteredSlashCommands.map((cmd, idx) => {
              const highlighted = idx === slashIndex;
              return (
                <button
                  type="button"
                  key={cmd.slash}
                  onMouseEnter={() => setSlashIndex(idx)}
                  onClick={() => triggerQuickCommand(cmd)}
                  className={`w-full flex items-center justify-between px-4 py-2.5 text-left transition-colors ${
                    highlighted ? 'bg-orange-500/15' : 'hover:bg-orange-500/10'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <code className="font-mono text-xs font-semibold text-orange-400 w-24 shrink-0">
                      {cmd.slash}
                    </code>
                    <span className="text-xs font-medium text-zinc-200 truncate">
                      {cmd.label}
                    </span>
                    <span className="text-xs text-zinc-500 hidden sm:inline truncate">
                      — {cmd.description}
                    </span>
                  </div>
                  <span className="text-[11px] font-mono text-zinc-500 shrink-0">
                    {highlighted ? 'Enter ↵' : 'Run'}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Multi-Line Elevated Composer Surface */}
      <div className="rounded-2xl bg-[#111115] border border-zinc-800/90 focus-within:border-orange-500/70 shadow-2xl p-3 transition-colors">
        <input
          ref={imageUploadRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          multiple
          onChange={handleImageFileChange}
          className="hidden"
        />

        {attachedImages.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 px-1 pb-2.5 mb-2 border-b border-zinc-800/70">
            {attachedImages.map((img, idx) => (
              <div
                key={`${img.name}-${idx}`}
                className="flex items-center gap-2 pr-1.5 pl-1 py-1 rounded-lg bg-[#070709] border border-orange-500/35 text-xs text-zinc-200"
              >
                <img
                  src={img.dataUrl}
                  alt={img.name}
                  className="w-7 h-7 rounded object-cover border border-zinc-800"
                />
                <span className="max-w-[120px] truncate font-mono text-[11px]">{img.name}</span>
                <button
                  type="button"
                  onClick={() =>
                    setAttachedImages((prev) => prev.filter((_, i) => i !== idx))
                  }
                  aria-label={`Remove ${img.name}`}
                  className="p-0.5 rounded text-zinc-500 hover:text-zinc-200"
                >
                  <X size={12} />
                </button>
              </div>
            ))}
            <span className="text-[11px] font-mono text-orange-400/90">
              Vision route active
            </span>
          </div>
        )}

        <div className="flex items-start gap-2.5 px-1 py-1">
          <Terminal size={16} className="text-orange-500 shrink-0 mt-1" />
          <textarea
            id="chatInput"
            ref={textareaRef}
            rows={1}
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Message J.A.R.V.I.S, paste code, or type / for commands..."
            autoComplete="off"
            className="flex-1 bg-transparent text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none resize-none leading-relaxed max-h-44 overflow-y-auto"
          />
        </div>

        {/* Bottom Composer Control Strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 mt-2 border-t border-zinc-800/80">
          {/* Left Controls */}
          <div className="flex items-center gap-1.5">
            <div className="relative" ref={attachMenuRef}>
              <button
                type="button"
                onClick={() => setShowAttachMenu(!showAttachMenu)}
                className="p-1.5 rounded-lg text-zinc-400 hover:text-orange-400 hover:bg-zinc-900 transition-colors"
                title="Tools & Actions"
                aria-label="Tools and actions"
              >
                <Plus size={16} />
              </button>

              {showAttachMenu && (
                <div className="absolute bottom-10 left-0 w-52 rounded-xl bg-[#111115] border border-zinc-800 shadow-2xl p-1.5 z-30 space-y-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setShowAttachMenu(false);
                      imageUploadRef.current?.click();
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs text-zinc-200 hover:bg-zinc-800 transition-colors text-left"
                  >
                    <Paperclip size={14} className="text-orange-500" />
                    <span>Attach Image (Vision)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowAttachMenu(false);
                      onOpenVision();
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs text-zinc-200 hover:bg-zinc-800 transition-colors text-left"
                  >
                    <ImageIcon size={14} className="text-orange-500" />
                    <span>Vision Frame Analyzer</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowAttachMenu(false);
                      onRegenerate();
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs text-zinc-200 hover:bg-zinc-800 transition-colors text-left"
                  >
                    <RefreshCw size={14} className="text-orange-500" />
                    <span>Regenerate Reply</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowAttachMenu(false);
                      onExportChat();
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs text-zinc-200 hover:bg-zinc-800 transition-colors text-left"
                  >
                    <FileDown size={14} className="text-orange-500" />
                    <span>Export Session (.md)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowAttachMenu(false);
                      onClearScreen();
                    }}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs text-zinc-200 hover:bg-zinc-800 transition-colors text-left"
                  >
                    <Trash2 size={14} className="text-orange-500" />
                    <span>Clear Chat</span>
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                setInputText('/');
                textareaRef.current?.focus();
              }}
              className="px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs font-mono text-orange-400 flex items-center gap-1 transition-colors whitespace-nowrap"
              title="Open Slash Command Menu"
            >
              <Command size={12} />
              <span>/cmds</span>
            </button>

            <button
              type="button"
              onClick={() =>
                onUpdateSettings({
                  ...settings,
                  handsFreeMode: !settings.handsFreeMode
                })
              }
              className={`px-2.5 py-1 rounded-lg border text-xs flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                settings.handsFreeMode
                  ? 'bg-orange-500/15 border-orange-500/40 text-orange-400 font-medium'
                  : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200'
              }`}
              title="Auto-send voice input on pause"
            >
              <Radio size={12} />
              <span className="hidden sm:inline">
                Hands-Free: {settings.handsFreeMode ? 'On' : 'Off'}
              </span>
            </button>

            <button
              type="button"
              data-testid="think-toggle"
              disabled={!activeSupportsThinking && !settings.thinkEnabled}
              onClick={() => {
                sfx.playClick();
                onUpdateSettings({
                  ...settings,
                  thinkEnabled: !settings.thinkEnabled
                });
              }}
              className={`px-2.5 py-1 rounded-lg border text-xs flex items-center gap-1.5 transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${
                thinkToggleActive
                  ? 'bg-orange-500/15 border-orange-500/40 text-orange-400 font-medium'
                  : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:text-zinc-200'
              }`}
              title={
                activeSupportsThinking
                  ? 'Toggle native Ollama thinking mode (Off = instant replies)'
                  : 'Active model does not support native thinking mode'
              }
            >
              <Brain size={12} />
              <span>Think: {thinkToggleActive ? 'On' : 'Off'}</span>
            </button>

            {speakingMsgId && (
              <button
                type="button"
                onClick={stopAllSpeech}
                className="px-2.5 py-1 rounded-lg bg-orange-500/15 border border-orange-500/40 text-orange-300 text-xs flex items-center gap-1.5 transition-colors whitespace-nowrap"
                title="Stop voice playback"
              >
                <VolumeX size={12} />
                <span>Stop Audio</span>
              </button>
            )}
          </div>

          {/* Right Controls: Model Route + Attach + Mic + Send/Stop */}
          <div className="flex items-center gap-2 w-full sm:w-auto min-w-0 justify-end">
            <select
              value={selectedModel}
              onChange={(e) => {
                if (e.target.value === MANAGE_MODELS_SELECT_VALUE) {
                  onOpenModelManager();
                  return;
                }
                onSelectModel(e.target.value);
              }}
              aria-label="Select AI Model"
              title={
                stats.hardware
                  ? `${stats.resolvedModel} · ${getModelOptionBadge(
                      stats.resolvedModel,
                      stats.hardware,
                      stats.installedModelDetails
                    )} · ${resolveTierNumCtx(
                      findModelDescriptor(stats.resolvedModel, stats.installedModelDetails),
                      stats.hardware
                    )} ctx (${stats.hardware.tier})`
                  : undefined
              }
              className="bg-zinc-900 border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-300 focus:outline-none focus:border-orange-500 min-w-0 flex-1 sm:flex-none sm:max-w-[250px] truncate"
            >
              {modelChoices.map((m) => (
                <option key={m} value={m}>
                  {formatModelOptionLabel(
                    m,
                    stats.resolvedModel,
                    stats.hardware,
                    stats.installedModelDetails
                  )}
                </option>
              ))}
              <option value={MANAGE_MODELS_SELECT_VALUE}>
                Manage Models...
              </option>
            </select>

            <button
              type="button"
              onClick={() => imageUploadRef.current?.click()}
              title="Attach image for vision chat"
              aria-label="Attach image"
              className={`p-1.5 rounded-lg transition-colors shrink-0 ${
                attachedImages.length > 0
                  ? 'bg-orange-500/15 text-orange-400'
                  : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900'
              }`}
            >
              <Paperclip size={15} />
            </button>

            <button
              type="button"
              onClick={toggleMic}
              title={isListening ? 'Stop listening' : 'Voice dictation'}
              aria-label="Voice dictation"
              className={`p-1.5 rounded-lg transition-colors shrink-0 ${
                isListening
                  ? 'bg-orange-500 text-black'
                  : 'text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900'
              }`}
            >
              {isListening ? <MicOff size={15} /> : <Mic size={15} />}
            </button>

            {isStreaming ? (
              <button
                type="button"
                id="stopBtn"
                onClick={onStopStreaming}
                title="Stop generating"
                aria-label="Stop generating"
                className="px-3.5 py-1.5 rounded-lg bg-[#070709] hover:bg-orange-500/15 border border-orange-500 text-orange-400 hover:text-orange-300 font-semibold text-xs flex items-center gap-1.5 transition-colors shrink-0 whitespace-nowrap shadow-[0_0_12px_rgba(249,115,22,0.18)]"
              >
                <Square size={11} className="fill-current" />
                <span>Stop</span>
              </button>
            ) : (
              <button
                type="button"
                id="sendBtn"
                onClick={handleSend}
                disabled={!inputText.trim() && attachedImages.length === 0}
                title="Send message (Enter)"
                className="px-3.5 py-1.5 rounded-lg bg-orange-500 hover:bg-orange-400 disabled:opacity-40 disabled:hover:bg-orange-500 text-black font-semibold text-xs flex items-center gap-1.5 transition-colors shrink-0 whitespace-nowrap"
              >
                <Send size={12} />
                <span>Send</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Single-Line Keyboard Hint + Live Warm-Up Status Pill */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-zinc-500">
        <span>Enter to send · Shift+Enter for new line</span>
        {stats.warmUpStatus === 'warming' ? (
          <span
            data-testid="chat-footer-warmup-status"
            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-orange-500/10 border border-orange-500/30 font-mono text-[11px] text-orange-300"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-orange-400 animate-pulse shrink-0" />
            <span>Warming up {stats.warmUpModel || settings.generalModel}...</span>
          </span>
        ) : stats.warmUpStatus === 'ready' || stats.activeProvider !== 'offline' ? (
          <span
            data-testid="chat-footer-warmup-status"
            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/25 font-mono text-[11px] text-emerald-400"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0" />
            <span>Ready</span>
          </span>
        ) : (
          <span
            data-testid="chat-footer-warmup-status"
            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-zinc-900 border border-zinc-800 font-mono text-[11px] text-zinc-500"
          >
            <span className="w-1.5 h-1.5 rounded-full bg-zinc-600 shrink-0" />
            <span>Offline</span>
          </span>
        )}
      </div>
    </div>
  );

  const hudEngineState = resolveHudEngineState({
    isStreaming,
    warmUpStatus: stats.warmUpStatus,
    activeProvider: stats.activeProvider
  });

  const welcomeStatus = formatWelcomeStatus({
    activeProvider: stats.activeProvider,
    warmUpStatus: stats.warmUpStatus,
    warmUpModel: stats.warmUpModel,
    resolvedModel: stats.resolvedModel,
    fallbackModel: settings.generalModel,
    probeLatencyMs: stats.probeLatencyMs
  });

  return (
    <div className="flex-1 flex min-h-0 bg-[#070709] relative">
      {/* Primary Stage */}
      <section className="flex-1 flex flex-col min-w-0 relative overflow-hidden">
        {/* Friendly Non-Blocking Ollama Recovery Banner */}
        {stats.ollamaProbeCompleted && !stats.ollamaReachable && !ollamaBannerDismissed && (
          <div
            role="status"
            data-testid="ollama-offline-banner"
            className="px-4 sm:px-5 py-2 bg-[#12100E] border-b border-orange-500/30 text-xs flex flex-wrap sm:flex-nowrap items-center justify-between gap-2.5 relative z-30 shrink-0"
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle size={14} className="text-orange-400 shrink-0" />
              <div className="min-w-0 truncate">
                <span className="font-semibold text-zinc-100">
                  Local AI Engine (Ollama) is not running.
                </span>{' '}
                <span className="text-zinc-400 hidden 2xl:inline">
                  {stats.geminiAvailable
                    ? 'Cloud fallback is active.'
                    : 'Launch Ollama or run ollama serve.'}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleRetryOllama}
                disabled={isRetryingOllama}
                className="px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200 font-medium inline-flex items-center gap-1.5 transition-colors whitespace-nowrap"
              >
                <RefreshCw
                  size={11}
                  className={`text-orange-400 ${isRetryingOllama ? 'animate-spin' : ''}`}
                />
                <span>{isRetryingOllama ? 'Checking...' : 'Retry Connection'}</span>
              </button>

              <a
                href="https://ollama.com/download"
                target="_blank"
                rel="noopener noreferrer"
                className="px-2.5 py-1 rounded-lg bg-orange-500/15 hover:bg-orange-500/25 border border-orange-500/40 text-orange-300 font-medium inline-flex items-center gap-1 transition-colors whitespace-nowrap"
              >
                <span>Download Ollama</span>
                <ExternalLink size={11} />
              </a>

              <button
                type="button"
                onClick={() => setOllamaBannerDismissed(true)}
                aria-label="Dismiss Ollama offline notice"
                className="p-1 rounded-md text-zinc-500 hover:text-zinc-200 hover:bg-zinc-900 transition-colors"
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}

        {/* Re-open Right Sidebar Toggle when Collapsed (xl+) */}
        {!showInspector && (
          <button
            type="button"
            onClick={onToggleInspector}
            title="Show Memory & Commands Sidebar"
            aria-label="Expand right sidebar"
            className="hidden xl:flex items-center justify-center p-2 rounded-lg bg-[#0A0A0D]/90 hover:bg-zinc-900 border border-zinc-800 hover:border-orange-500/40 text-zinc-400 hover:text-orange-400 shadow-lg transition-colors absolute top-4 right-4 z-30"
          >
            <PanelRightOpen size={15} />
          </button>
        )}

        {/* Whisper-Subtle Ambient Triangle Watermark (4% opacity, static) during active chats */}
        {messages.length > 0 && (
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none z-0">
            <ArcReactor size={240} isActive={false} pulsing={false} ambient={true} />
          </div>
        )}

        {messages.length === 0 ? (
          /* Centered Zero-State Stage when Session is Fresh */
          <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 sm:py-5 flex flex-col items-center relative z-10">
            <div className={`w-full ${contentMaxWidthClass} mx-auto my-auto flex flex-col items-center text-center space-y-4 transition-[max-width] duration-250 ease-out`}>
              <JarvisHudCore
                size={232}
                engineState={hudEngineState}
              />

              <div className="space-y-1.5">
                <h1 className="text-2xl sm:text-3xl font-display font-bold text-zinc-100 tracking-tight text-balance">
                  At your service, Sir.
                </h1>
                <p
                  data-testid="welcome-status-line"
                  className="text-xs sm:text-sm text-zinc-400 max-w-lg mx-auto transition-colors duration-300"
                >
                  Status:{' '}
                  <span
                    className={`font-mono tabular-nums ${
                      welcomeStatus.kind === 'offline'
                        ? 'text-amber-400/80'
                        : welcomeStatus.kind === 'warming'
                        ? 'text-orange-400'
                        : 'text-sky-300'
                    }`}
                  >
                    {welcomeStatus.label}
                  </span>
                </p>
              </div>

              {renderComposerCard()}

              {/* 2x2 One-Click Starter Prompt Grid */}
              <div
                data-testid="starter-prompts-grid"
                className="w-full grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-left"
              >
                {STARTER_PROMPTS.map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    onClick={() => handleStarterPromptClick(chip)}
                    className="group flex items-start gap-3 px-4 py-3 rounded-xl bg-[#111115] hover:bg-[#16161C] border border-zinc-800/90 hover:border-orange-500/45 transition-colors text-left"
                  >
                    <div className="mt-0.5">{getStarterIcon(chip.id)}</div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold text-zinc-100 group-hover:text-orange-400 transition-colors">
                        {chip.title}
                      </div>
                      <div className="text-xs text-zinc-400 mt-0.5 leading-snug">
                        {chip.description}
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          /* Active Conversation Stream + Bottom Composer */
          <>
            <div
              id="chatScroll"
              ref={chatScrollRef}
              onScroll={handleScroll}
              className="flex-1 overflow-y-auto px-4 sm:px-6 py-6 space-y-6 relative z-10"
            >
              <div className={`${contentMaxWidthClass} mx-auto space-y-6 transition-[max-width] duration-250 ease-out`}>
                {messages.map((m) => {
                  const isUser = m.role === 'user';
                  const isEditingThis = editingMsgId === m.id;
                  const isLatestAssist = !isUser && m.id === lastAssistantId;

                  return (
                    <ChatMessageItem
                      key={m.id}
                      message={m}
                      isLatestAssist={isLatestAssist}
                      isStreamingMessage={isStreaming && isLatestAssist}
                      isAnyStreaming={isStreaming}
                      resolvedModel={stats.resolvedModel}
                      activeProvider={stats.activeProvider}
                      isCopied={copiedMsgId === m.id}
                      isSpeaking={speakingMsgId === m.id}
                      isEditing={isEditingThis}
                      editingText={isEditingThis ? editingText : ''}
                      onChangeEditingText={setEditingText}
                      onCancelEdit={cancelEditMessage}
                      onCommitEdit={commitEditMessage}
                      onStartEdit={startEditMessage}
                      onCopy={handleCopyMessage}
                      onSpeak={handleSpeakMessage}
                      onRegenerate={onRegenerate}
                      onContinue={onContinueMessage}
                      onRetryNoThink={onRetryNoThink}
                    />
                  );
                })}
              </div>
            </div>

            {/* Floating Jump-to-Latest Button when Scrolled Up */}
            {!isNearBottom && (
              <div className="absolute bottom-36 left-1/2 -translate-x-1/2 z-30">
                <button
                  type="button"
                  onClick={scrollToLatest}
                  className="px-3.5 py-1.5 rounded-full bg-[#111115] hover:bg-zinc-900 border border-orange-500/40 text-xs font-medium text-orange-400 shadow-xl flex items-center gap-1.5 transition-colors whitespace-nowrap"
                >
                  <ArrowDown size={13} />
                  <span>Jump to latest</span>
                </button>
              </div>
            )}

            <div className="px-4 sm:px-6 pb-4 pt-2 bg-[#070709]/95 border-t border-zinc-900 relative z-20">
              {renderComposerCard()}
            </div>
          </>
        )}
      </section>

      {/* Right-Hand Collapsible Memory & Quick Commands Dock (xl+) */}
      <div
        aria-hidden={!showInspector}
        className={`hidden xl:flex shrink-0 overflow-hidden transition-[width,opacity] duration-250 ease-out z-20 ${
          showInspector
            ? 'w-80 opacity-100 visible border-l border-zinc-900'
            : 'w-0 opacity-0 invisible border-l-0 pointer-events-none'
        }`}
      >
        <aside className="w-80 shrink-0 bg-[#0A0A0D] flex flex-col justify-between p-4 overflow-y-auto">
          <div className="space-y-6">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-xs font-display font-semibold text-zinc-200">
                  Active Memory Bank
                </h3>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Passive reference facts used only when relevant.
                </p>
              </div>
              <button
                type="button"
                onClick={onToggleInspector}
                title="Collapse Memory & Commands Sidebar"
                aria-label="Collapse right sidebar"
                className="p-2 rounded-lg border bg-orange-500/15 border-orange-500/40 text-orange-400 hover:bg-orange-500/25 transition-colors shrink-0"
              >
                <PanelRightClose size={15} />
              </button>
            </div>

            {/* Quick Add Memory Form */}
            <form onSubmit={handleQuickAddMemory} className="space-y-2">
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  placeholder="Key"
                  value={quickMemKey}
                  onChange={(e) => setQuickMemKey(e.target.value)}
                  className="bg-[#070709] border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-orange-500"
                />
                <input
                  type="text"
                  placeholder="Value"
                  value={quickMemVal}
                  onChange={(e) => setQuickMemVal(e.target.value)}
                  className="bg-[#070709] border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-orange-500"
                />
              </div>
              <button
                type="submit"
                className="w-full py-1.5 px-3 rounded-lg bg-orange-500 hover:bg-orange-400 text-black text-xs font-semibold transition-colors"
              >
                + Store Fact
              </button>
            </form>

            {/* Stored Memory Items */}
            <div className="divide-y divide-zinc-900 border border-zinc-800/90 rounded-xl bg-[#070709]">
              {Object.entries(memory).length === 0 ? (
                <div className="p-4 text-xs text-zinc-500 text-center">
                  No memories stored yet.
                </div>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-2 px-3 py-2 bg-zinc-900/40">
                    <span className="text-[11px] font-mono text-zinc-400 tabular-nums">
                      Saved ({Object.keys(memory).length})
                    </span>
                    {confirmClearMemory ? (
                      <div className="flex items-center gap-2 text-[11px]">
                        <span className="text-zinc-400">Clear all?</span>
                        <button
                          type="button"
                          onClick={() => {
                            sfx.playClick();
                            onUpdateMemory({});
                            setConfirmClearMemory(false);
                          }}
                          className="text-rose-400 hover:text-rose-300 font-semibold transition-colors"
                        >
                          Confirm
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmClearMemory(false)}
                          className="text-zinc-400 hover:text-zinc-200 transition-colors"
                        >
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmClearMemory(true)}
                        className="text-[11px] text-zinc-500 hover:text-rose-400 transition-colors flex items-center gap-1"
                        title="Clear all saved memory facts"
                      >
                        <Trash2 size={11} />
                        <span>Clear All</span>
                      </button>
                    )}
                  </div>
                  {Object.entries(memory).map(([k, v]) => (
                    <div
                      key={k}
                      className="flex items-start justify-between gap-2 px-3 py-2.5 text-xs"
                    >
                      <div className="flex-1 min-w-0">
                        <div
                          className="font-mono font-medium text-orange-400 break-words"
                          title={k}
                        >
                          {k}
                        </div>
                        <div
                          className="text-zinc-400 mt-0.5 leading-relaxed break-words line-clamp-3"
                          title={v}
                        >
                          {v}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          const next = { ...memory };
                          delete next[k];
                          onUpdateMemory(next);
                        }}
                        className="text-zinc-600 hover:text-rose-400 p-1 -mt-0.5 transition-colors shrink-0"
                        title="Delete memory"
                        aria-label={`Delete ${k}`}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  ))}
                </>
              )}
            </div>

            {/* 1-Click Instant Commands */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-display font-semibold text-zinc-200">
                  Quick Commands
                </h3>
                <button
                  type="button"
                  onClick={onOpenCapabilities}
                  className="text-[11px] text-zinc-400 hover:text-orange-400 transition-colors"
                >
                  View All
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {QUICK_SLASH_COMMANDS.slice(0, 6).map((btn) => (
                  <button
                    type="button"
                    key={btn.slash}
                    onClick={() => triggerQuickCommand(btn)}
                    title={btn.description}
                    className="px-2.5 py-2 rounded-lg bg-[#070709] hover:bg-zinc-900 border border-zinc-800/90 hover:border-orange-500/40 text-xs text-zinc-300 text-left truncate transition-colors"
                  >
                    <span className="font-mono text-orange-400">{btn.slash}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Bottom-Right Session Policy Card (mirrors bottom-left Engine Diagnostics) */}
          <div className="pt-4 mt-4 border-t border-zinc-900 shrink-0">
            <div className="p-3 rounded-xl bg-[#070709] border border-zinc-800/90 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-display font-semibold text-zinc-200">
                  Session Policy
                </span>
              </div>
              <div className="space-y-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">Routing</span>
                  <span className="font-mono text-zinc-300 tabular-nums">
                    Sticky (3 turns)
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">Context Window</span>
                  <span className="font-mono text-zinc-300 tabular-nums">
                    6 turns
                  </span>
                </div>
              </div>
            </div>
          </div>
        </aside>
      </div>
    </div>
  );
};
