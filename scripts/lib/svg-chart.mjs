const palette = ['#4C78A8', '#F58518', '#54A24B', '#B279A2', '#E45756', '#72B7B2'];
const font = 'font-family="Helvetica, Arial, sans-serif"';

function escapeXml(text) {
  return String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

export function formatNumber(value, decimals) {
  return new Intl.NumberFormat('pt-BR', { maximumFractionDigits: decimals, minimumFractionDigits: 0 }).format(value);
}

function niceStep(maximum, ticks) {
  const raw = maximum / ticks;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const residual = raw / magnitude;
  const factor = residual > 5 ? 10 : residual > 2 ? 5 : residual > 1 ? 2 : 1;
  return factor * magnitude;
}

export function groupedBarChart({ title, unit, categories, series, decimals = 1, width = 760, height = 380 }) {
  const margin = { top: 64, right: 24, bottom: 56, left: 72 };
  const plotWidth = width - margin.left - margin.right;
  const plotHeight = height - margin.top - margin.bottom;
  const maximum = Math.max(...series.flatMap((entry) => entry.values), 0);
  const step = niceStep(maximum || 1, 4);
  const top = Math.ceil((maximum || 1) / step) * step;
  const y = (value) => margin.top + plotHeight - (value / top) * plotHeight;
  const groupWidth = plotWidth / categories.length;
  const barWidth = Math.min(64, (groupWidth * 0.7) / series.length);
  const label = (value) => `${formatNumber(value, decimals)}${unit ? ` ${unit}` : ''}`;

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" ${font}>`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="${margin.left}" y="28" font-size="17" font-weight="bold" fill="#222">${escapeXml(title)}</text>`,
  ];
  let legendX = margin.left;
  series.forEach((entry, index) => {
    parts.push(`<rect x="${legendX}" y="40" width="12" height="12" fill="${palette[index % palette.length]}"/>`);
    parts.push(`<text x="${legendX + 18}" y="50" font-size="13" fill="#333">${escapeXml(entry.name)}</text>`);
    legendX += 18 + Math.ceil(String(entry.name).length * 7.2) + 24;
  });
  for (let tick = 0; tick <= top + step / 2; tick += step) {
    const ty = y(tick);
    parts.push(`<line x1="${margin.left}" y1="${ty.toFixed(1)}" x2="${width - margin.right}" y2="${ty.toFixed(1)}" stroke="#e3e3e3"/>`);
    parts.push(`<text x="${margin.left - 8}" y="${(ty + 4).toFixed(1)}" font-size="12" fill="#555" text-anchor="end">${escapeXml(label(tick))}</text>`);
  }
  categories.forEach((category, categoryIndex) => {
    const groupStart = margin.left + categoryIndex * groupWidth + (groupWidth - barWidth * series.length) / 2;
    series.forEach((entry, seriesIndex) => {
      const value = entry.values[categoryIndex];
      const x = groupStart + seriesIndex * barWidth;
      const barTop = y(value);
      const barHeight = margin.top + plotHeight - barTop;
      parts.push(
        `<rect class="bar" x="${x.toFixed(1)}" y="${barTop.toFixed(1)}" width="${(barWidth - 4).toFixed(1)}" height="${barHeight.toFixed(2)}" fill="${palette[seriesIndex % palette.length]}"/>`,
      );
      parts.push(`<text x="${(x + (barWidth - 4) / 2).toFixed(1)}" y="${(barTop - 6).toFixed(1)}" font-size="12" fill="#222" text-anchor="middle">${escapeXml(label(value))}</text>`);
    });
    parts.push(
      `<text x="${(margin.left + categoryIndex * groupWidth + groupWidth / 2).toFixed(1)}" y="${height - margin.bottom + 22}" font-size="13" fill="#333" text-anchor="middle">${escapeXml(category)}</text>`,
    );
  });
  parts.push(`<line x1="${margin.left}" y1="${margin.top + plotHeight}" x2="${width - margin.right}" y2="${margin.top + plotHeight}" stroke="#999"/>`);
  parts.push('</svg>');
  return `${parts.join('\n')}\n`;
}
