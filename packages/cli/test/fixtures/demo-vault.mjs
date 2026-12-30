// A synthetic vault for the app page (D-28 part B): browser checks and screenshots. Every person, place, address and
// text is invented. `node demo-vault.mjs <new or empty folder>` makes <folder>/vault (setup finished) and <folder>/later.zip.
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeSettings, writeWizardProgress } from 'foundry-wizard';
import { syntheticEmail, writeZipArchive } from 'importers/fixtures';

const BIN = fileURLToPath(new URL('../../bin/backthought.mjs', import.meta.url));
export const DEMO_PASSPHRASE = 'TEST ONLY demo passphrase';

/** [date, from, subject, text] */
const MAILS = [
  ['2026-12-28T18:05:00Z', 'Nora Fieldling', 'Photos of the kitchen shelf', 'Here is the shelf after the second coat. The kitchen looks bigger already. I don\'t think we need the third bracket, but I kept it in the drawer just in case.'],
  ['2026-12-28T09:12:00Z', 'Harbour Tiles', 'Your order is ready to collect', 'Your order for 4 boxes of sage green kitchen tiles is ready. Bring this message with you. We are open until 17:00 on weekdays.'],
  ['2026-12-27T16:40:00Z', 'Tobin Marsh', 'Re: Walk on Sunday', 'Ten o\'clock at the old mill works for me. I\'ll bring soup. The path by the river is still closed, so let\'s take the upper one.'],
  ['2026-12-27T08:00:00Z', 'Riverside Library', 'Two books are due soon', '"Bread for slow mornings" and "The lighthouse map" are due on 3 January. You can renew each of them once.'],
  ['2026-12-23T19:25:00Z', 'Nora Fieldling', 'Menu for the 24th', 'Soup, the big pie and your plum cake. Could you bring the large kitchen scale? Ours broke last week.'],
  ['2026-12-22T11:30:00Z', 'Pell and Rowe Heating', 'Boiler service: what we found', 'The boiler is in good order. We replaced one seal. The pressure should stay between 1 and 1.5 bar. Next service: December next year.'],
  ['2026-12-21T07:45:00Z', 'Tobin Marsh', 'Lost glove', 'Is the grey glove in your hall mine? If so, please keep it for Sunday.'],
  ['2026-12-19T14:10:00Z', 'Ilse Garrow', 'Choir: words for the last two songs', 'The words are below. We don\'t sing the third verse of the first song. Please learn the ending of the second one by heart.'],
  ['2026-12-18T10:00:00Z', 'Harbour Tiles', 'We received your order', 'Thank you. You ordered 4 boxes of sage green kitchen tiles and one bag of light grey grout. We will write again when they arrive.'],
  ['2026-12-17T20:15:00Z', 'Nora Fieldling', 'Tile color', 'Sage green wins. The white ones looked cold next to the kitchen window. I measured again: 3.4 square metres with the corner.'],
  ['2026-12-15T12:20:00Z', 'Fennimore Dental', 'Your visit on 12 January', 'We expect you on 12 January at 9:20. If you can\'t come, please tell us at least one day before.'],
  ['2026-12-14T17:00:00Z', 'Oskar Venn', 'Quote for the kitchen worktop', 'Oak, oiled, 240 by 62 cm, with a cut-out for the sink. I can fit the worktop in the second week of January. The price holds until the end of the month.'],
  ['2026-12-12T09:30:00Z', 'Ilse Garrow', 'Choir: concert plan', 'We meet at 18:00 in the side room. Dark clothes, no scarves. The concert starts at 19:00 and lasts about an hour.'],
  ['2026-12-10T08:15:00Z', 'Greenbank Allotments', 'Water is off for the winter', 'The taps at the allotments are closed until March. Please empty your barrels before the first hard frost.'],
  ['2026-12-08T21:05:00Z', 'Tobin Marsh', 'That bread recipe', '500 g flour, 350 g water, 10 g salt, a spoon of starter. Mix at night and bake in the morning. Don\'t open the lid for the first 25 minutes.'],
  ['2026-12-05T13:40:00Z', 'Oskar Venn', 'Visit to measure the kitchen', 'I can come on Thursday at four to measure the kitchen. It takes about half an hour. Please clear the wall by the window.'],
  ['2026-12-03T10:10:00Z', 'Riverside Library', 'The book you asked for is here', '"Repairing old wooden floors" is at the front desk until 10 December.'],
  ['2026-11-29T15:55:00Z', 'Nora Fieldling', 'Kitchen: list of what we agreed', '1. Tiles behind the sink. 2. New worktop. 3. One long shelf. 4. We keep the old table. Paint can wait until spring.'],
  ['2026-11-26T18:30:00Z', 'Tobin Marsh', 'Train times', 'There is one at 8:12 and one at 9:42. The later one is direct. I would take that.'],
  ['2026-11-22T09:00:00Z', 'Greenbank Allotments', 'Seed swap', 'Bring what you have left over: beans, squash, marigold. Labels help. The swap is in the shed, from ten to noon.'],
  ['2026-11-18T11:45:00Z', 'Fennimore Dental', 'Time for a check-up', 'Your last visit was ten months ago. Call us or answer this message to choose a time.'],
  ['2026-11-14T19:20:00Z', 'Ilse Garrow', 'Choir: new rehearsal room', 'From next week we rehearse in the school hall. The entrance is on the garden side.'],
  ['2026-11-09T16:00:00Z', 'Pell and Rowe Heating', 'Offer: yearly boiler service', 'We can do the yearly service of your boiler in the week of 21 December. It takes about an hour.'],
  ['2026-11-02T07:30:00Z', 'Tobin Marsh', '', 'I left the ladder behind your shed. No hurry.'],
];
const VEG = ['carrots, leeks and a small squash', 'kale, beetroot and apples', 'potatoes, onions and chard', 'celeriac, pears and spinach', 'cabbage, parsnips and garlic'];

const quote = name => `"${name}" <${syntheticEmail(name.toLowerCase().replaceAll(/[^a-z]+/gu, '-'))}>`;
const message = (id, date, from, subject, text, type = 'text/plain') => [
  `From ${id}@xxx Tue Apr 11 14:30:00 +0000 2023`, `Message-ID: <demo-${id}@local>`, `From: ${quote(from)}`, `To: ${quote('Robin Example')}`,
  `Date: ${new Date(date).toUTCString().replace('GMT', '+0000')}`, ...(subject ? [`Subject: ${subject}`] : []),
  'X-Gmail-Labels: Inbox,Important,Opened,Category updates',
  'MIME-Version: 1.0', `Content-Type: ${type}; charset="utf-8"`, '', text, '',
].join('\r\n');

function mbox() {
  const all = [...MAILS];
  for (let week = 0; week < 26; week++) {
    const date = new Date(Date.UTC(2026, 11, 16, 6, 30) - week * 7 * 86400000);
    all.push([date.toISOString(), 'Millbrook Veg Box', `Your veg box for ${date.toLocaleDateString('en', { day: 'numeric', month: 'long', timeZone: 'UTC' })}`,
      `This week: ${VEG[week % VEG.length]}. We deliver on Wednesday before noon. Leave last week's box by the door.`]);
  }
  const rows = all.map(([date, from, subject, text], i) => message(i, date, from, subject, text));
  // Hostile text: it must show as plain words, and nothing may load or run.
  rows.push(message('hostile', '2026-12-20T05:00:00Z', 'Prize Office', 'You won <img src=x onerror=alert(1)>',
    '<p>Claim your <b>prize</b> today.</p><img src="https://tracker.invalid/p.gif"><script>document.title="owned"</script><p>javascript:alert(1)</p>', 'text/html'));
  // More text than `show` gives back.
  const line = n => `Entry ${n}. The minutes of the meeting continue here: the roof, the fence, the shared tools and who holds the key to the shed.`;
  rows.push(message('long', '2026-12-16T17:30:00Z', 'Greenbank Allotments', 'Minutes of all meetings since 1998',
    Array.from({ length: 11000 }, (_, i) => line(i + 1)).join('\r\n')));
  return rows.join('');
}

function calendar(name, events) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', `X-WR-CALNAME:${name}`,
    ...events.flatMap(([start, summary, location], i) => ['BEGIN:VEVENT', `UID:${name}-${i}`,
      start.includes(':') ? `DTSTART;TZID=${start}` : start.includes('T') ? `DTSTART:${start}` : `DTSTART;VALUE=DATE:${start}`, `SUMMARY:${summary}`, ...(location ? [`LOCATION:${location}`] : []), 'END:VEVENT']),
    'END:VCALENDAR', ''].join('\r\n');
}
const HOME = calendar('Home', [
  ['20261210T160000Z', 'Measure the kitchen', 'At home'], ['America/Chicago:20261222T090000', 'Boiler service', 'At home'], ['20261224', 'Dinner with Nora'],
  ['20261227T160000Z', 'Walk with Tobin', 'The old mill'], ['America/Chicago:20270112T092000', 'Dentist', 'Fennimore Dental'], ['20270113', 'Kitchen worktop is fitted']]);
const CHOIR = calendar('Choir', [['20261121', 'First rehearsal in the school hall'], ['20261219T180000Z', 'Concert', 'Side room']]);

const CONTACTS = [['Nora Fieldling', 'Neighbor. Has the spare key.'], ['Tobin Marsh', 'Walks, bread, ladder.'], ['Ilse Garrow', 'Choir.'],
  ['Oskar Venn', 'Carpenter. Kitchen worktop.'], ['Pell and Rowe Heating', 'Boiler service once a year.']]
  .map(([name, note]) => ['BEGIN:VCARD', 'VERSION:3.0', `FN:${name}`, `EMAIL:${syntheticEmail(name.toLowerCase().replaceAll(/[^a-z]+/gu, '-'))}`, `NOTE:${note}`, 'END:VCARD', ''].join('\r\n')).join('');

const zip = (path, files) => writeZipArchive(path, files.map(([name, text]) => ({ path: name, data: Buffer.from(text, 'utf8'), compression: 'deflate' })));

/** Make the vault with the built CLI, as a person would, and mark the setup as finished. */
export async function makeDemoVault(dir) {
  const vault = join(dir, 'vault');
  const first = join(dir, 'takeout.zip');
  await zip(first, [['Takeout/Mail/All.mbox', mbox()], ['Takeout/Calendar/Home.ics', HOME], ['Takeout/Calendar/Choir.ics', CHOIR],
    ['Takeout/Contacts/All/All.vcf', CONTACTS]]);
  await zip(join(dir, 'later.zip'), [['Takeout/Mail/All.mbox', message('later-1', '2026-12-29T08:20:00Z', 'Oskar Venn', 'The worktop is oiled',
    'It needs two days to dry. I will bring it on the 13th.') + message('later-2', '2026-12-29T17:45:00Z', 'Nora Fieldling', 'Grout', 'Light grey was right. Come and see it.')]]);
  for (const argv of [['init'], ['import', first]]) {
    const run = spawnSync(process.execPath, [BIN, ...argv, '--vault', vault, '--passphrase-stdin', '--json'],
      { input: `${DEMO_PASSPHRASE}\n`, encoding: 'utf8', windowsHide: true });
    if (run.status !== 0) throw new Error(`${argv[0]}: ${run.stderr}`);
    if (argv[0] === 'import') console.log(run.stdout.trim().slice(0, 400));
  }
  writeSettings(vault, 0);
  writeWizardProgress(vault, 6, true);
  return vault;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await makeDemoVault(resolve(process.argv[2]));
