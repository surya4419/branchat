import { GitBranch, Clock, ChevronRight } from 'lucide-react';
import type { Subchat } from '../../types';

interface SubChatSummaryCardProps {
  subchat: Subchat;
  onClick: (subchatId: string) => void;
}

function timeAgo(dateString: string): string {
  const diffMs = Date.now() - new Date(dateString).getTime();
  const mins = Math.floor(diffMs / 60000);
  const hours = Math.floor(diffMs / 3600000);
  const days = Math.floor(diffMs / 86400000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 7) return `${days}d ago`;
  return new Date(dateString).toLocaleDateString();
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}...` : text);

/** Card shown under the message a sub-chat branched from. */
export function SubChatSummaryCard({ subchat, onClick }: SubChatSummaryCardProps) {
  const merged = subchat.status === 'resolved';
  const label = !merged
    ? 'Sub-chat in progress'
    : subchat.contextSaved
      ? 'Sub-chat merged · context saved'
      : 'Sub-chat merged · context not saved';
  const tone = !merged
    ? 'bg-amber-50/80 dark:bg-amber-900/10 border-amber-200/70 dark:border-amber-800/40 text-amber-700 dark:text-amber-300'
    : subchat.contextSaved
      ? 'bg-blue-50/80 dark:bg-blue-900/10 border-blue-200/60 dark:border-blue-800/40 text-blue-700 dark:text-blue-300'
      : 'bg-gray-50 dark:bg-gray-800/40 border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300';

  const topic = subchat.selectedText || subchat.title;
  const detail = merged && subchat.contextSaved && subchat.summary ? subchat.summary : '';

  return (
    <button
      type="button"
      onClick={() => onClick(subchat.id)}
      className={`my-2 w-full text-left p-2.5 border rounded-lg cursor-pointer hover:shadow-sm transition-all duration-150 group ${tone}`}
      title="Open this sub-chat"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-1 min-w-0">
          <GitBranch size={14} className="flex-shrink-0" />
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-0.5">
              <span className="text-xs font-medium">{label}</span>
              <span className="text-[10px] opacity-70 flex items-center gap-0.5">
                <Clock size={10} />
                {timeAgo(subchat.resolvedAt ?? subchat.createdAt)}
              </span>
            </div>
            <p className="text-xs text-gray-700 dark:text-gray-300 line-clamp-2">
              <span className="font-medium">"{clip(topic.replace(/\s+/g, ' '), 60)}"</span>
              {detail && ` - ${clip(detail, 140)}`}
            </p>
            <span className="text-[10px] opacity-70 mt-0.5 inline-block">
              {Math.ceil(subchat.messageCount / 2)} {Math.ceil(subchat.messageCount / 2) === 1 ? 'question' : 'questions'}
            </span>
          </div>
        </div>
        <ChevronRight size={16} className="opacity-60 group-hover:translate-x-0.5 transition-all duration-150 flex-shrink-0" />
      </div>
    </button>
  );
}
