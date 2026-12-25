const examples = [
  {
    label: 'Webhooks',
    answers: [
      {
        question: 'Can I remove the event ID check?',
        note: 'The provider retries a webhook if our reply times out. A retry can arrive even after the first payment succeeded.',
        action:
          'Keep the event ID check. I’ll add a test that delivers the same payment twice and checks for one charge.',
        reason:
          'A retry can cause a second charge. The region list tells you where events come from, but only the retry explains the ID check.',
      },
      {
        question: 'Which payment regions send us webhooks?',
        note: 'Our endpoint accepts webhook deliveries from both the US and EU payment regions.',
        action: 'I’ll keep both regions on the allowlist when I update the endpoint.',
        reason:
          'Both notes mention webhook events. The routing decision names the two regions that send them.',
      },
    ],
  },
  {
    label: 'Deploys',
    answers: [
      {
        question: 'Can we drop the old field now?',
        note: 'Mobile clients before version 4 still read this field. We agreed to remove it after those versions stop sending requests.',
        action: 'I’ll check the client versions in the traffic report before changing the response.',
        reason:
          'Removing the field depends on which clients still read it. A documentation change can’t answer that question.',
      },
      {
        question: 'What did we call the new field?',
        note: 'The API reference renamed customer_name to display_name.',
        action: 'I’ll use display_name in the new client.',
        reason: 'The migration note explains when to remove a field. The API reference gives its new name.',
      },
    ],
  },
  {
    label: 'Time zones',
    answers: [
      {
        question: 'Why store a local date here?',
        note: 'Billing days follow the customer’s local calendar. Converting midnight to UTC moved some renewals into the previous month.',
        action: 'I’ll keep the local date and test month-end renewals on both sides of UTC.',
        reason:
          'Display settings tell you how to show a date. The renewal rule tells you which day to store.',
      },
      {
        question: 'Which time zone does the dashboard show?',
        note: 'The billing dashboard displays timestamps in UTC.',
        action: 'I’ll label the chart in UTC so it matches the dashboard.',
        reason:
          'The question is about the display. The rule for storing renewal dates applies to billing calculations.',
      },
    ],
  },
];

export function renderExample() {
  const choices = examples.map(
    ({ label }, i) => `<button data-story="${i}" aria-pressed="${i === 0}">${label}</button>`,
  );
  const panels = examples.flatMap(({ answers }, i) =>
    answers.map(
      ({ question, note, action, reason }, j) => `
    <div data-answer="${question}"${i || j ? ' hidden' : ''}>
      <div class="exchange">
        <div><small>01 &nbsp; From ${j ? 'another session' : 'Claude Code'}</small><h3>Top memory</h3><p>${note}</p></div>
        <div><small>02 &nbsp; Codex</small><h3>What changes in the code</h3><p>${action}</p></div>
      </div>
      <details class="ranking">
        <summary>Why this memory?</summary>
        <div><small>Also in this project</small><p>${answers[1 - j].note}</p></div>
        <div><small>Why this note ranks higher</small><p>${reason}</p></div>
        <a href="/how-myco-learns#system1">How Myco uses decision models ↗</a>
      </details>
    </div>`,
    ),
  );
  return `<div class="demo" id="demo">
    <div class="demohead">
      <span class="eyebrow">Example search</span>
      <div class="choices" hidden>${choices.join('')}</div>
    </div>
    <div class="query">
      <small>Codex asks</small>
      <h3 aria-live="polite">${examples[0].answers[0].question}</h3>
      <button data-change hidden>↻ &nbsp; Change question</button>
    </div>
    ${panels.join('')}
  </div>`;
}
