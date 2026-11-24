import { useState, useRef, useEffect } from 'react';
import { Send, Paperclip, X, Quote, Mic, Square, Loader2 } from 'lucide-react';
import { useVoiceInput } from '../../hooks/useVoiceInput';

interface BranChatComposerProps {
  onSend: (message: string) => void;
  disabled?: boolean;
  placeholder?: string;
  /** Text to place in the box, for example "Follow-up: ". */
  initialValue?: string;
  /** Text the user selected in a reply and wants to ask about. Sent together with the question. */
  selectedContext?: string;
  onClearContext?: () => void;
  /** Documents uploaded for the next message, shown as chips in the box. */
  attachments?: Array<{ id: string; filename: string }>;
  onRemoveAttachment?: (id: string) => void;
  /** Called when the paperclip is clicked. Without it the paperclip is hidden. */
  onAttachRequest?: () => void;
  /** Shown above the box, for example a sign-in nudge. */
  notice?: string;
}

export function BranChatComposer({
  onSend,
  disabled = false,
  placeholder = 'Ask BranChat',
  initialValue = '',
  selectedContext,
  onClearContext,
  attachments = [],
  onRemoveAttachment,
  onAttachRequest,
  notice,
}: BranChatComposerProps) {
  const [message, setMessage] = useState(initialValue);
  const [voiceError, setVoiceError] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const { isRecording, isTranscribing, startRecording, stopRecording } = useVoiceInput({
    onTranscript: (text) => {
      setVoiceError('');
      setMessage((current) => (current.trim() ? `${current.trim()} ${text}` : text));
      textareaRef.current?.focus();
    },
    onError: (error) => {
      setVoiceError(error);
      window.setTimeout(() => setVoiceError(''), 4000);
    },
  });

  // Prefill from a follow-up request.
  useEffect(() => {
    if (initialValue) {
      setMessage(initialValue);
      textareaRef.current?.focus();
    }
  }, [initialValue]);

  // Move focus into the box when the user picks text to ask about.
  useEffect(() => {
    if (selectedContext) textareaRef.current?.focus();
  }, [selectedContext]);

  useEffect(() => {
    const el = textareaRef.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    }
  }, [message]);

  const canSend = message.trim().length > 0 && !disabled && !isRecording && !isTranscribing;

  const submit = () => {
    if (!canSend) return;
    const question = message.trim();
    const text = selectedContext ? `Regarding: "${selectedContext}"\n\nQuestion: ${question}` : question;
    setMessage('');
    onClearContext?.();
    onSend(text);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className="px-6 pb-6 pt-2 bg-white dark:bg-[#1a1a1a]">
      <div className="max-w-3xl mx-auto">
        {notice && (
          <div className="mb-3 text-sm text-gray-600 dark:text-gray-400 text-center">{notice}</div>
        )}

        {selectedContext && (
          <div className="mb-3 bg-gray-50 dark:bg-[#2a2a2a] border border-gray-200 dark:border-gray-600 rounded-lg p-3">
            <div className="flex items-start gap-2">
              <Quote size={16} className="text-gray-500 dark:text-gray-400 mt-0.5 flex-shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="text-sm text-gray-600 dark:text-gray-400 mb-1">Selected text:</div>
                <div className="text-sm text-gray-800 dark:text-gray-200 italic line-clamp-2">"{selectedContext}"</div>
              </div>
              <button
                type="button"
                onClick={onClearContext}
                className="p-1 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors flex-shrink-0"
                title="Clear selected text"
              >
                <X size={14} />
              </button>
            </div>
          </div>
        )}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          className="relative"
        >
          {voiceError && (
            <div className="absolute -top-12 left-0 right-0 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-red-600 dark:text-red-400 text-sm px-4 py-2 rounded-lg">
              {voiceError}
            </div>
          )}

          <div className="flex flex-col bg-gray-50 dark:bg-[#2a2a2a] border border-gray-200 dark:border-gray-600 rounded-3xl shadow-sm focus-within:shadow-lg focus-within:border-gray-300 dark:focus-within:border-gray-500 transition-all">
            {attachments.length > 0 && (
              <div className="px-4 pt-3 pb-2 flex flex-wrap gap-2 border-b border-gray-200 dark:border-gray-600">
                {attachments.map((doc) => (
                  <div
                    key={doc.id}
                    className="inline-flex items-center gap-2 px-2 py-1.5 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg text-xs"
                  >
                    <Paperclip size={12} className="text-red-500" />
                    <span className="text-gray-900 dark:text-gray-100 font-medium max-w-[150px] truncate">{doc.filename}</span>
                    <button
                      type="button"
                      onClick={() => onRemoveAttachment?.(doc.id)}
                      className="p-0.5 hover:bg-red-100 dark:hover:bg-red-800 rounded transition-colors"
                      title="Hide this label (the document stays available to the chat)"
                    >
                      <X size={12} className="text-gray-600 dark:text-gray-400" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="flex items-end">
              {onAttachRequest && (
                <button
                  type="button"
                  onClick={onAttachRequest}
                  className="flex-shrink-0 p-5 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
                  disabled={disabled}
                  title="Upload documents"
                  aria-label="Upload documents"
                >
                  <Paperclip size={22} />
                </button>
              )}

              <textarea
                ref={textareaRef}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder={isRecording ? 'Listening...' : isTranscribing ? 'Transcribing...' : placeholder}
                disabled={disabled}
                rows={1}
                className={`flex-1 resize-none bg-transparent border-0 outline-none py-5 pr-2 text-gray-900 dark:text-gray-100 placeholder-gray-500 dark:placeholder-gray-400 text-lg leading-6 max-h-[200px] overflow-y-auto scrollbar-thin ${onAttachRequest ? '' : 'pl-5'}`}
                style={{ minHeight: '32px' }}
              />

              <button
                type="button"
                onClick={() => (isRecording ? stopRecording() : startRecording())}
                className={`flex-shrink-0 p-4 m-2 rounded-full transition-all ${
                  isRecording
                    ? 'text-red-500 dark:text-red-400 animate-pulse'
                    : 'text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                }`}
                disabled={disabled || isTranscribing}
                title={isRecording ? 'Stop recording' : 'Voice input'}
                aria-label={isRecording ? 'Stop recording' : 'Start voice input'}
              >
                {isTranscribing ? (
                  <Loader2 size={20} className="animate-spin" />
                ) : isRecording ? (
                  <Square size={20} />
                ) : (
                  <Mic size={20} />
                )}
              </button>

              <button
                type="submit"
                disabled={!canSend}
                aria-label="Send message"
                className={`flex-shrink-0 p-4 m-2 rounded-full transition-all ${
                  canSend
                    ? 'bg-[#1a73e8] hover:bg-[#1557b0] text-white shadow-md hover:shadow-lg'
                    : 'bg-gray-200 dark:bg-gray-600 text-gray-400 dark:text-gray-500 cursor-not-allowed'
                }`}
              >
                <Send size={20} />
              </button>
            </div>
          </div>

          <div className="text-xs text-gray-500 dark:text-gray-400 text-center mt-3">
            BranChat can make mistakes. Check important info.
          </div>
        </form>
      </div>
    </div>
  );
}
