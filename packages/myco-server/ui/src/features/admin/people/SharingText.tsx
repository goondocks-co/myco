import { SHARING_TERMS_TITLE, type SharingAnswer } from '@goondocks/myco-shared/sharing';

/** A sentence with each command it names, in backticks, set as code. */
function Sentence({ text }: { text: string }) {
  return <>{text.split('`').map((part, index) => index % 2 === 0 ? part : <code key={index} className="t-mono text-ink">{part}</code>)}</>;
}

const LINK = /^https?:\/\/\S+$/;

/** What a server's machines share, and its own terms where it has any: the same words on the join page and in Settings. */
export function SharingText({ text, terms }: SharingAnswer) {
  return (
    <div className="flex flex-col gap-s5" data-sharing="">
      {text.map((part) => (
        <div key={part.title} className="flex flex-col gap-s2">
          <h3 className="t-body font-medium text-ink">{part.title}</h3>
          <ul className="flex max-w-measure list-disc flex-col gap-s2 pl-s5 t-small text-ink-2">
            {part.points.map((point) => <li key={point}><Sentence text={point} /></li>)}
          </ul>
        </div>
      ))}
      {terms !== null && (
        <div className="flex flex-col gap-s2" data-sharing-terms="">
          <h3 className="t-body font-medium text-ink">{SHARING_TERMS_TITLE}</h3>
          {LINK.test(terms)
            ? <a href={terms} target="_blank" rel="noreferrer" className="t-small text-primary underline break-words">{terms}</a>
            : <p className="max-w-measure whitespace-pre-wrap t-small text-ink-2 break-words">{terms}</p>}
        </div>
      )}
    </div>
  );
}
