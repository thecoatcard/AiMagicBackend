import {describe,it,expect} from 'vitest';
import {previewSchedule,nextOccurrence} from '../../src/services/flowSchedule.js';
const now=new Date('2026-12-25T00:00:00Z');
describe('authoritative Wave3 schedule grammar',()=>{
  it('parses polite and weekday recurring requests with explicit zone',()=>{
    const p=previewSchedule('Could you check Gmail subject build every weekday at 08:30 UTC','Asia/Kolkata',now);
    expect(p.timezone).toBe('UTC');expect(p.schedule).toEqual({kind:'weekdays',time:'08:30'});
    expect(p.nextRunAt).toBe('2026-12-25T08:30:00.000Z');
    expect(nextOccurrence(p.schedule,p.timezone,new Date('2026-12-25T08:30:00.000Z')).toISOString()).toBe('2026-12-28T08:30:00.000Z');
    expect(previewSchedule('Every weekday at 8 PM, please check Gmail subject build','Asia/Kolkata',now).scope.operation).toBe('check_gmail_metadata');
  });
  it('rejects private topics before transport while retaining public technical topics',()=>{
    expect(()=>previewSchedule('Every day at 8 PM, review public news about Aadhaar 123456789012','UTC',now)).toThrow();
    expect(previewSchedule('Find public news about Java release every day at 8 PM','UTC',now).scope.operation).toBe('public_topic_news');
  });
  it('clarifies missing action and rejects conflicting clock or negation rather than guessing',()=>{
    for(const text of ['Schedule a reminder every day at 8 PM','Do not check Gmail subject build every day at 8 PM','Could you check Gmail subject build every weekday at 8','Check Gmail subject build every weekday at 8 PM at 9 PM'])expect(()=>previewSchedule(text,'UTC',now)).toThrow();
    expect(previewSchedule('Schedule a reminder to review notes every day at 8 PM','UTC',now).scope.kind).toBe('device');
  });
});
