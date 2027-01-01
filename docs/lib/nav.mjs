export const NAV = [
  {
    group: 'Start',
    items: [
      {
        slug: 'start',
        title: 'Choose a starting point',
        summary: 'Join a team, run a server or connect a bot.',
      },
      { slug: 'quickstart', title: 'Join a team', summary: 'Connect a machine and see your first session.' },
      {
        slug: 'self-hosting',
        title: 'Run your own Myco',
        summary: 'Choose this machine or Cloudflare and finish setup.',
      },
      {
        slug: 'external-agents',
        title: 'Connect a bot or cloud agent',
        summary: 'Give a bot or code reviewer access to one project through MCP.',
      },
    ],
  },
  {
    group: 'Use Myco',
    items: [
      {
        slug: 'dashboard',
        title: 'Find a session',
        summary: 'Revisit work, see plans and check what Myco learned.',
      },
      {
        slug: 'how-myco-learns',
        title: 'How memory works',
        summary: 'See how Myco curates notes and ranks search results.',
      },
      {
        slug: 'agents',
        title: 'Agent compatibility',
        summary: 'Check capture, context and import limits by agent.',
      },
      {
        slug: 'agent-tools',
        title: 'Tools and skills',
        summary: 'Search, follow a source and record a finding.',
      },
      {
        slug: 'tool-files',
        title: 'Show another tool',
        summary: 'Describe a tool so sessions tell what was done with it.',
      },
    ],
  },
  {
    group: 'Operate',
    items: [
      { slug: 'runners', title: 'Set up a runner', summary: 'Register a machine and check the first job.' },
      {
        slug: 'configuration',
        title: 'Configure Myco',
        summary: 'Separate server, project and machine choices.',
      },
      { slug: 'updates', title: 'Update Myco', summary: 'Update a member, runner or server.' },
      {
        slug: 'upgrade',
        title: 'Move from 1.4',
        summary: 'Preserve history and check the cutover.',
        docsOnly: true,
      },
      {
        slug: 'recovery',
        title: 'Back up and restore',
        summary: 'Check the available recovery copy and its coverage.',
      },
      {
        slug: 'architecture/hosted-rewind',
        title: 'Hosted data retention',
        summary: 'Understand the limits of a database restore.',
      },
    ],
  },
  {
    group: 'Help',
    items: [
      { slug: 'access', title: 'Who sees what', summary: 'Understand project access before capturing work.' },
      {
        slug: 'troubleshooting',
        title: 'Troubleshoot capture',
        summary: 'Check sign-in, queued work and delivery.',
      },
      {
        slug: 'secret-in-myco',
        title: 'Respond to a leaked secret',
        summary: 'Replace the secret and trace remaining copies.',
      },
    ],
  },
  {
    group: 'Reference',
    items: [
      {
        slug: 'architecture/platform-packages',
        title: 'Platforms and installers',
        summary: 'Compare operating systems and hosting limits.',
      },
      {
        slug: 'architecture/actors-and-boundaries',
        title: 'Roles and permissions',
        summary: 'Separate user actions, coding agents and runner work.',
      },
    ],
  },
];

export function allSlugs() {
  return NAV.flatMap((group) => group.items.map((item) => item.slug));
}
