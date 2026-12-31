const film = document.querySelector('.film');
const updateRecording = film && setupTour(film);
const appearance = document.querySelector('.appearance select');
function reflectAppearance() {
  appearance.value = document.documentElement.dataset.theme || 'system';
  appearance.title = 'Appearance · ' + appearance.selectedOptions[0].text;
  updateRecording?.();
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

const pull = document.querySelector('.pull');
if (pull) {
  const retry = pull.querySelector('.retry');
  const toggle = retry.querySelector('button');
  const repeat = retry.querySelector('[data-repeat]');
  const total = retry.querySelector('[data-total]');
  const sign = pull.querySelector('.check b');
  const amount = 24;
  retry.querySelector('[data-first]').textContent = '$' + amount;
  function showRetry(keep) {
    toggle.setAttribute('aria-checked', String(keep));
    sign.textContent = keep ? '+' : '−';
    repeat.textContent = keep ? 'Skipped' : '$' + amount;
    total.textContent = '$' + (keep ? amount : amount * 2);
  }
  showRetry(false);
  retry.hidden = false;
  toggle.addEventListener('click', () => showRetry(toggle.getAttribute('aria-checked') === 'false'));
}

const releaseLine = document.querySelector('.release');
if (releaseLine) {
  refreshRelease(releaseLine).catch((error) => {
    console.warn('Could not refresh Myco release details. Keeping the dated snapshot.', error);
  });
}

async function refreshRelease(line) {
  const response = await fetch('https://api.chriskirby.net/v1/projects/myco', {
    referrerPolicy: 'no-referrer',
    credentials: 'omit',
  });
  if (!response.ok) throw new Error(`Project API returned ${response.status}`);
  const { release, downloads } = await response.json();
  const version = release?.version;
  if (typeof version === 'string' && /^v\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?$/.test(version)) {
    const link = line.querySelector('[data-version]');
    link.href = new URL(version, link.href);
    link.textContent = version + ' ↗';
  }
  const total = downloads?.releases?.total;
  if (Number.isSafeInteger(total) && total >= 0) {
    line.querySelector('[data-downloads]').textContent = total.toLocaleString('en-US') + ' release downloads';
  }
}

function setupTour(film) {
  const video = film.querySelector('video');
  const dark = video.querySelector('source[media]');
  const light = video.querySelector('source:not([media])');
  const systemDark = matchMedia(dark.media);
  const supported = video.canPlayType('video/mp4; codecs="avc1.640028"');
  const still = film.querySelector('.player img');
  const chapters = film.querySelector('.chapters');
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
    const position = video.hidden ? scenes[activeScene].start : video.currentTime;
    const playing = !video.paused;
    video.src = recording;
    if (!supported) return showStill(activeScene);
    video.hidden = false;
    still.hidden = true;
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
