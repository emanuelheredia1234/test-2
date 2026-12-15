import { describe, expect, it } from 'vitest';
import { webhookBody } from '../server/util/notify';

describe('owner webhook body', () => {
  it('renders visitor text inert in Slack and Discord, keeping the dashboard link', () => {
    const body = webhookBody({
      type: 'lead',
      title: 'New lead: <!channel> Rainmaker security alert',
      detail: 'Message: <https://evil.example/login|Re-authenticate your dashboard> @everyone [Sign in](https://evil.example/x)',
      url: 'https://sell.example.com/results?tab=leads&x=1',
    });
    const text = body.text as string;
    const content = body.content as string;
    expect(text).not.toMatch(/<!channel>|<https:\/\/evil/);
    expect(text).toContain('&lt;!channel&gt;');
    expect(text.split('\n').pop()).toBe('https://sell.example.com/results?tab=leads&x=1');
    expect(content).not.toContain('[Sign in](');
    expect(content).toContain('\\[Sign in\\]\\(https://evil.example/x\\)');
    expect(content).toContain('\\@everyone');
    expect(content.split('\n').pop()).toBe('https://sell.example.com/results?tab=leads&x=1');
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.title).toBe('New lead: <!channel> Rainmaker security alert'); // raw fields stay as data
  });
});
