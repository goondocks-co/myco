const appearance = document.querySelector('.appearance select');
const video = document.querySelector('.player video');
const updateTour = video && setupTour(video);
function reflectAppearance() {
  appearance.value = document.documentElement.dataset.theme || 'system';
  appearance.title = 'Appearance · ' + appearance.selectedOptions[0].text;
  updateTour?.();
}
reflectAppearance();
appearance.closest('label').hidden = false;
appearance.addEventListener('change', () => {
  applyAppearance(appearance.value);
  reflectAppearance();
  try {
    if (appearance.value === 'system') localStorage.removeItem(appearanceKey);
    else localStorage.setItem(appearanceKey, appearance.value);
  } catch (error) {
    console.warn('Could not save the appearance for future visits.', error);
  }
});
window.addEventListener('storage', (event) => {
  if ((event.key === appearanceKey || event.key === null) && event.storageArea === localStorage) {
    applyAppearance(event.newValue);
    reflectAppearance();
  }
});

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

const retry = document.querySelector('.retry');
if (retry) {
  const toggle = retry.querySelector('button');
  const [first, repeat, total] = retry.querySelectorAll('strong');
  const sign = document.querySelector('.pull .check b');
  const amount = 24;
  first.textContent = '$' + amount;
  function showRetry(keep) {
    toggle.setAttribute('aria-checked', String(keep));
    sign.textContent = keep ? '+' : '−';
    repeat.textContent = keep ? 'Skipped' : first.textContent;
    total.textContent = '$' + (keep ? amount : amount * 2);
  }
  showRetry(false);
  retry.hidden = false;
  toggle.addEventListener('click', () => showRetry(toggle.getAttribute('aria-checked') === 'false'));
}

function setupTour(video) {
  const [dark, light] = video.querySelectorAll('source');
  const systemDark = matchMedia(dark.media);
  const supported = video.canPlayType('video/mp4; codecs="avc1.640028"');
  const still = video.nextElementSibling;
  const chapters = document.querySelector('.chapters');
  const buttons = chapters.querySelectorAll('button');
  const scenes = [
    { start: 0, image: 'found', alt: 'Knowledge search results for webhook' },
    { start: 5.58, image: 'decision', alt: 'Decision to check the event ID to prevent duplicate charges' },
    { start: 10.45, image: 'history', alt: 'Original Claude Code session explaining the payment retry' },
  ];
  let activeScene = 0;
  function mark(index) {
    activeScene = index;
    buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
  }
  function showStill(index) {
    video.hidden = true;
    still.src = new URL(scenes[index].image + '.png', video.src);
    still.alt = scenes[index].alt;
    still.hidden = false;
    mark(index);
  }
  function play() {
    video.play().catch(() => {
      if (video.error) showStill(activeScene);
    });
  }
  function updateRecording() {
    const mode = document.documentElement.dataset.theme ?? (systemDark.matches ? 'dark' : 'light');
    const recording = mode === 'dark' ? dark.src : light.src;
    if (video.src === recording) return;
    const position = video.currentTime;
    const playing = !video.paused;
    video.src = recording;
    if (!supported || video.hidden) return showStill(activeScene);
    video.poster = new URL('myco-dashboard.png', recording);
    if (position > 0) {
      video.preload = 'auto';
      video.currentTime = position;
    }
    if (playing) play();
  }
  systemDark.addEventListener('change', updateRecording);
  chapters.hidden = false;
  for (const control of document.querySelectorAll('[data-scene]')) {
    control.addEventListener('click', () => {
      const i = Number(control.dataset.scene);
      if (video.hidden) return showStill(i);
      mark(i);
      video.currentTime = scenes[i].start;
      play();
    });
  }
  video.addEventListener('timeupdate', () => {
    if (!video.hidden) mark(scenes.findLastIndex((scene) => video.currentTime >= scene.start));
  });
  video.addEventListener('error', () => showStill(activeScene));
  if (supported && 'IntersectionObserver' in window && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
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
  return updateRecording;
}
