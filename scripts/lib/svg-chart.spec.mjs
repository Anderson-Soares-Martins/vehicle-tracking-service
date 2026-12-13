import { describe, expect, it } from 'vitest';
import { groupedBarChart } from './svg-chart.mjs';

const chart = () =>
  groupedBarChart({
    title: 'Pico: conexão × duração',
    unit: 'ms',
    categories: ['Conexão p95', 'Duração <p95>'],
    series: [
      { name: 'backlog 511', values: [1054.02, 454.5] },
      { name: 'backlog 4096', values: [7.85, 1621.57] },
    ],
    decimals: 1,
  });

describe('groupedBarChart', () => {
  it('draws one bar per series and category, with the value written in Brazilian format', () => {
    const svg = chart();

    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg.match(/<rect class="bar"/g)).toHaveLength(4);
    for (const label of ['1.054 ms', '454,5 ms', '7,9 ms', '1.621,6 ms']) {
      expect(svg).toContain(`>${label}<`);
    }
  });

  it('names the series in a legend and escapes text', () => {
    const svg = chart();

    expect(svg).toContain('>backlog 511<');
    expect(svg).toContain('>backlog 4096<');
    expect(svg).toContain('Duração &lt;p95&gt;');
    expect(svg).toContain('>Pico: conexão × duração<');
  });

  it('scales the tallest bar to the plot height', () => {
    const heights = [...chart().matchAll(/<rect class="bar"[^>]* height="([\d.]+)"/g)].map((match) => Number(match[1]));

    expect(Math.max(...heights)).toBeGreaterThan(Math.min(...heights) * 100);
  });
});
