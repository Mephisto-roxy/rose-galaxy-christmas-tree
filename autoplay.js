const CYCLE_SECONDS = 18;
const DEFAULT_SCENE = { ornaments: true, lights: true, star: true, gifts: true };

function mountMusic() {
  const audio = document.getElementById('music');
  const button = document.getElementById('music-toggle');
  audio.volume = 0.55;

  function updateMusicButton() {
    button.textContent = audio.paused ? '开启音乐' : '关闭音乐';
    button.setAttribute('aria-pressed', String(!audio.paused));
  }

  audio.addEventListener('play', updateMusicButton);
  audio.addEventListener('pause', updateMusicButton);
  button.addEventListener('click', async () => {
    if (!audio.paused) {
      audio.pause();
      return;
    }
    try {
      await audio.play();
    } catch {
      button.textContent = '重试音乐';
    }
  });
}

export function mountAutoplay({ world, app, canvas, gift, encodeGift, limits, toggleAscii }) {
  const byId = id => document.getElementById(id);
  const scene = gift?.state ?? DEFAULT_SCENE;
  const note = byId('note');
  const dialog = byId('send');
  const compose = byId('send-form');
  const result = byId('send-result');
  const link = byId('link');
  const copy = byId('copy');
  let startedAt;
  let stageIndex;
  let nextStageAt;
  let nextSnowAt;

  const stages = [
    [0.12, () => world.layGround()],
    [0.38, () => {
      world.growTier();
      return world.treeDone;
    }],
  ];
  if (scene.ornaments) stages.push([0.32, () => world.addOrnaments()]);
  else if (scene.lights) stages.push([0.32, () => world.hangLights()]);
  if (scene.star) stages.push([1.8, () => world.placeStar()]);
  if (scene.gifts) stages.push([0.75, () => world.placeGifts()]);
  stages.push([0.55, () => { nextSnowAt = world.time; }]);
  if (scene.snowman) stages.push([0.45, () => world.buildSnowmanNow()]);
  if (gift) stages.push([1.4, () => { note.hidden = false; }]);

  function restart() {
    world.reset();
    if (gift) world.setStyle(gift.style);
    startedAt = world.time;
    stageIndex = 0;
    nextStageAt = startedAt + stages[0][0];
    nextSnowAt = Infinity;
    note.hidden = true;
    canvas.style.opacity = '0';
  }

  function update() {
    const elapsed = world.time - startedAt;
    if (!gift && elapsed >= CYCLE_SECONDS) {
      restart();
      return;
    }
    const fade = Math.min(1, elapsed / 0.45, gift ? 1 : (CYCLE_SECONDS - elapsed) / 0.8);
    canvas.style.opacity = String(fade);

    const stage = stages[stageIndex];
    if (stage && world.time >= nextStageAt && stage[1]() !== false) {
      stageIndex += 1;
      nextStageAt = world.time + (stages[stageIndex]?.[0] ?? 0);
    }
    if (world.time >= nextSnowAt) {
      world.letItSnow(16);
      nextSnowAt = world.time + 0.24;
    }
  }

  if (gift) {
    app.classList.add('gift-mode');
    byId('note-to').textContent = gift.to ? `送给 ${gift.to}` : '';
    byId('note-msg').textContent = gift.msg || '圣诞快乐';
    byId('note-from').textContent = gift.from ? `— ${gift.from}` : '';
  }

  byId('open-send').addEventListener('click', () => {
    result.hidden = true;
    compose.hidden = false;
    dialog.showModal();
  });
  byId('send-close').addEventListener('click', () => dialog.close());
  byId('to').maxLength = limits.name;
  byId('from').maxLength = limits.name;
  byId('msg').maxLength = limits.message;
  compose.addEventListener('submit', event => {
    event.preventDefault();
    const encoded = encodeGift({
      to: byId('to').value, from: byId('from').value, msg: byId('msg').value,
      state: scene, style: world.style,
    });
    link.value = `${location.origin}${location.pathname}#g=${encoded}`;
    const post = new URL('https://x.com/intent/post');
    post.searchParams.set('text', '送你一棵圣诞树 🎄');
    post.searchParams.set('url', link.value);
    byId('post-x').href = post.href;
    compose.hidden = true;
    result.hidden = false;
  });
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(link.value);
    } catch {
      link.select();
      if (!document.execCommand('copy')) return;
    }
    copy.textContent = '已复制';
    setTimeout(() => { copy.textContent = '复制链接'; }, 1500);
  });
  byId('make-own').addEventListener('click', () => {
    history.replaceState(null, '', location.pathname + location.search);
    location.reload();
  });

  const query = new URLSearchParams(location.search);
  if (query.has('frame')) document.body.classList.add('frame169');
  if (query.has('rec')) app.classList.add('clean');
  window.addEventListener('keydown', event => {
    if (dialog.open || event.ctrlKey || event.metaKey || event.target.closest('input, textarea')) return;
    if (event.key.toLowerCase() === 'r') restart();
    if (event.key.toLowerCase() === 'a') toggleAscii();
    if (event.key.toLowerCase() === 'h') app.classList.toggle('clean');
    if (event.key.toLowerCase() === 'f') document.body.classList.toggle('frame169');
  });

  mountMusic();
  restart();
  return update;
}
