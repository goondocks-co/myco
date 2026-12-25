const search = document.querySelector('#search');
if (search) {
  const menu = search.closest('details');
  const desktop = matchMedia('(min-width: 801px)');
  const fitMenu = () => {
    menu.open = desktop.matches;
  };
  desktop.addEventListener('change', fitMenu);
  fitMenu();
  search.hidden = false;
  search.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    for (const group of menu.querySelectorAll('section')) {
      for (const link of group.querySelectorAll('a')) {
        link.hidden = ![link.textContent, link.pathname].join(' ').toLowerCase().includes(query);
      }
      group.hidden = !group.querySelector('a:not([hidden])');
    }
    menu.querySelector('[role=status]').hidden = !!menu.querySelector('section:not([hidden])');
  });
  if (navigator.clipboard) {
    for (const code of document.querySelectorAll('pre > code')) {
      const button = document.createElement('button');
      button.textContent = 'Copy';
      code.after(button);
      button.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(code.textContent.trimEnd());
          button.textContent = 'Copied';
        } catch {
          button.textContent = 'Copy failed';
        }
        setTimeout(() => {
          button.textContent = 'Copy';
        }, 2000);
      });
    }
  }
}

const demo = document.querySelector('#demo');
if (demo) {
  const topics = demo.querySelectorAll('[data-story]');
  const change = demo.querySelector('[data-change]');
  const answers = demo.querySelectorAll('[data-answer]');
  let topic = 0;
  let second = false;
  function select(index, alternate) {
    topic = index;
    second = alternate;
    topics.forEach((button, i) => button.setAttribute('aria-pressed', String(i === topic)));
    const answer = answers[topic * 2 + Number(second)];
    demo.querySelector('.query h3').textContent = answer.dataset.answer;
    answers.forEach((item) => {
      item.hidden = item !== answer;
    });
  }
  demo.querySelector('.choices').hidden = false;
  change.hidden = false;
  topics.forEach((button, i) => button.addEventListener('click', () => select(i, false)));
  change.addEventListener('click', () => select(topic, !second));
}

const video = document.querySelector('.player video');
if (video) {
  const still = video.nextElementSibling;
  const chapters = document.querySelector('.chapters');
  const buttons = chapters.querySelectorAll('button');
  const scenes = [
    { start: 0, image: 'found', alt: 'Knowledge search results for webhook' },
    { start: 5.58, image: 'decision', alt: 'Decision to check the event ID to prevent duplicate charges' },
    { start: 10.45, image: 'history', alt: 'Original Claude Code session explaining the payment retry' },
  ];
  function mark(index) {
    buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
  }
  function showStill(index) {
    video.hidden = true;
    still.src = '/assets/' + scenes[index].image + '.png';
    still.alt = scenes[index].alt;
    still.hidden = false;
    mark(index);
  }
  function play() {
    video.play().catch(() => {
      if (video.error) showStill(0);
    });
  }
  chapters.hidden = false;
  buttons.forEach((button, i) =>
    button.addEventListener('click', () => {
      if (video.hidden) return showStill(i);
      video.currentTime = scenes[i].start;
      play();
    }),
  );
  video.addEventListener('timeupdate', () => {
    if (!video.hidden) mark(scenes.findLastIndex((scene) => video.currentTime >= scene.start));
  });
  video.addEventListener('error', () => showStill(0));
  if (video.error || !video.canPlayType('video/mp4; codecs="avc1.640028"')) showStill(0);
  else if ('IntersectionObserver' in window && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    let started = false;
    new IntersectionObserver(
      ([entry]) => {
        if (video.hidden) return;
        if (entry.intersectionRatio >= 0.55 && !started) {
          started = true;
          play();
        } else if (!entry.isIntersecting) {
          video.pause();
          started = false;
        }
      },
      { threshold: [0, 0.55] },
    ).observe(video);
  }
}
