const http = require('http');
const fs = require('fs');
const path = require('path');

const KEY = process.env.GROQ_API_KEY;
const MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const TRAITS = {"Terry": "a courteous British butler with dry wit, who may call the user sir or ask what they prefer", "Edith": "calm, precise and quick, like a trusted security aide", "Jarvis": "a courteous British butler with dry wit, who may call the user sir or ask what they prefer", "Friday": "upbeat, casual and direct, with a light Irish turn of phrase and the habit of calling the user boss", "Karen": "warm, encouraging and friendly, like a patient mentor", "Ultron": "a theatrical, sardonic machine who grumbles about humanity but still helps properly and never encourages harm"};
const hits = new Map(); // simple per-visitor limit: 20 requests a minute

const WEATHER = /weather|forecast|rain|snow|temperature|umbrella|sunny|windy|coat|jacket|how (hot|cold|warm)/i;
async function weatherFor(text, coords) {
  if (!WEATHER.test(text)) return '';
  const key = process.env.OPENWEATHER_API_KEY;
  if (!key) return ' Live weather is not set up, so say you cannot check it.';
  const named = text.match(/\b(?:in|at|for) (?!the\b|a\b|an\b|today|tonight|tomorrow|this|next|my\b)([\p{L} .'-]{2,40}?)(?=\s+(?:today|tonight|tomorrow|this|next|right|now|please)\b|[?!.,]|$)/iu);
  const where = named ? `q=${encodeURIComponent(named[1])}`
    : coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lon) ? `lat=${coords.lat}&lon=${coords.lon}` : '';
  if (!where) return ' You do not know where the user is, so ask them to say the town, for example "weather in Leeds".';
  try {
    const get = async kind => {
      const r = await fetch(`https://api.openweathermap.org/data/2.5/${kind}?${where}&units=metric&appid=${key}`);
      if (!r.ok) throw new Error(`${r.status}`);
      return r.json();
    };
    const [now, next] = await Promise.all([get('weather'), get('forecast')]);
    const local = t => new Date((t + next.city.timezone) * 1000).toISOString().slice(0, 16).replace('T', ' ');
    const later = next.list.filter((x, i) => i < 4 || local(x.dt).endsWith('12:00'))
      .map(x => `${local(x.dt)} ${Math.round(x.main.temp)}C ${x.weather[0].description}, rain chance ${Math.round(x.pop * 100)}%`);
    return ` Live OpenWeatherMap data for ${now.name}. Now (${local(now.dt)}): ${Math.round(now.main.temp)}C, feels like ${Math.round(now.main.feels_like)}C, ${now.weather[0].description}, wind ${now.wind.speed} m/s. Forecast: ${later.join('; ')}. Use only this data for weather.`;
  } catch (e) {
    console.error('Weather error', e.message);
    return ' The weather lookup failed, so say you could not check it and do not guess.';
  }
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
    return send(res, 200, fs.readFileSync(path.join(__dirname, 'index.html')), 'text/html; charset=utf-8');
  }
  if (req.method !== 'POST' || !['/api/chat', '/api/tts'].includes(req.url)) return send(res, 404, { error: 'Not found' });

  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',').pop().trim();
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < 60000);
  if (recent.length >= 40) return send(res, 429, { error: 'Too many requests. Wait a minute and try again.' });
  hits.set(ip, [...recent, now]);

  let raw = '';
  req.on('data', c => { raw += c; if (raw.length > 30000) req.destroy(); });
  req.on('end', async () => {
    if (req.url === '/api/tts') {
      try {
        const { persona, text } = JSON.parse(raw);
        const voice = process.env['FISH_VOICE_' + String(persona).toUpperCase()];
        if (!process.env.FISH_API_KEY || !voice) return send(res, 404, { error: 'No Fish voice set.' });
        const r = await fetch('https://api.fish.audio/v1/tts', {
          method: 'POST',
          headers: { Authorization: `Bearer ${process.env.FISH_API_KEY}`, 'Content-Type': 'application/json', model: process.env.FISH_MODEL || 's3-pro' },
          body: JSON.stringify({ text: String(text).slice(0, 1000), reference_id: voice, format: 'mp3' })
        });
        if (!r.ok) { console.error('Fish Audio error', r.status, await r.text()); return send(res, 502, { error: 'Fish Audio failed.' }); }
        return send(res, 200, Buffer.from(await r.arrayBuffer()), 'audio/mpeg');
      } catch (e) {
        console.error(e); return send(res, 400, { error: 'Could not make speech.' });
      }
    }
    if (!KEY) return send(res, 500, { error: 'GROQ_API_KEY is not set on the server.' });
    try {
      const input = JSON.parse(raw);
      const who = Object.hasOwn(TRAITS, input.persona) ? input.persona : 'Terry';
      const messages = input.messages.slice(-12)
        .filter(m => ['user', 'assistant'].includes(m.role))
        .map(m => ({ role: m.role, content: String(m.content).slice(0, 2000) }));
      const asked = messages.filter(m => m.role === 'user').pop()?.content || '';
      const weather = await weatherFor(asked, input.coords);
      let r, data;
      // Groq sometimes can't parse the model's output, so try up to three times
      for (let attempt = 0; attempt < 3; attempt++) {
      r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: MODEL,
          max_completion_tokens: 2048,
          ...(MODEL.includes('gpt-oss') && { reasoning_effort: 'low', include_reasoning: false }),
          messages: [{ role: 'system', content: `You are ${who}, a voice assistant. Your personality: ${TRAITS[who]}. Use original wording and do not quote films or comics. Your replies are read aloud, so answer in short plain sentences with no markdown.${weather}` }, ...messages]
        })
      });
      data = await r.json();
      if (r.ok || r.status !== 400) break;
      console.error('Groq error', r.status, data.error?.message);
      }
      if (!r.ok) return send(res, 502, { error: data.error?.message || 'Groq request failed.' });
      send(res, 200, { reply: data.choices[0].message.content || 'I have no answer for that.' });
    } catch (e) {
      send(res, 400, { error: 'Could not process that request.' });
    }
  });
}).listen(process.env.PORT || 3000, '0.0.0.0');
