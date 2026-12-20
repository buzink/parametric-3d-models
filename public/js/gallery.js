// Gallery page: one card per model in models.json.

const config = await fetch('models.json', { cache: 'no-cache' }).then((r) => r.json());
document.title = config.site.title;
document.getElementById('site-title').textContent = config.site.title;
document.getElementById('site-description').textContent = config.site.description ?? '';

const gallery = document.getElementById('gallery');
for (const model of config.models) {
  const card = document.createElement('a');
  card.className = 'card';
  card.href = `model.html?m=${encodeURIComponent(model.id)}`;
  if (model.image) {
    const img = document.createElement('img');
    img.src = model.image;
    img.alt = '';
    img.loading = 'lazy';
    card.append(img);
  }
  const body = document.createElement('div');
  body.className = 'card-body';
  const title = document.createElement('h2');
  title.textContent = model.title;
  const text = document.createElement('p');
  text.textContent = model.description ?? '';
  const cta = document.createElement('span');
  cta.className = 'btn primary';
  cta.textContent = 'Customize';
  body.append(title, text, cta);
  card.append(body);
  gallery.append(card);
}
