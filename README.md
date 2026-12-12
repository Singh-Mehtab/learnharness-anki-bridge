<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/banner-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/readme/banner-light.png">
    <img src="docs/images/readme/banner-light.png" alt="Anki Bridge" width="720">
  </picture>
</h1>

<p align="center"><strong>Make Anki cards from what you learn in LearnHarness.</strong></p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#card-types">Card types</a> ·
  <a href="#check-anki-reviews">Check Anki reviews</a> ·
  <a href="#what-goes-where">What goes where</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

<p align="center"><sub>Source version 1.0.0 · <a href="https://github.com/Singh-Mehtab/learnharness-anki-bridge/releases/latest">Download</a> · AGPL-3.0</sub></p>

Anki Bridge is a community plugin for [LearnHarness](https://github.com/amosblomqvist/learnharness). Your model drafts flashcards from the ideas in your knowledge graph. You edit and approve each draft, then send it to [Anki](https://apps.ankiweb.net/) or download it as a package. Anki schedules the reviews.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/how-it-works-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/readme/how-it-works-light.png">
  <img src="docs/images/readme/how-it-works-light.png" alt="Diagram in three parts separated by dashed lines. In LearnHarness, step 1 is choosing ideas, and replies you flag during teaching mark their ideas. In step 2 a model drafts cards, and in step 3 you edit, drop or approve each draft. In Anki, you press Send to add approved cards, or download an .apkg to import, and Anki schedules your reviews. Back in LearnHarness, you find weak spots: the ideas you keep missing in Anki, with a link to the session to relearn them.">
</picture>

## How it works

### Flag replies while you learn

When a teaching reply covers something you want to keep, press **Flag for Anki** in the session's top bar. This flags the latest finished reply. Without a note, the flag asks for a card for each idea LearnHarness extracts from the reply. Add a note, such as a mistake you made, to ask the writer to focus on the ideas that answer it. Cmd+Shift+A, or Ctrl+Shift+A on Windows and Linux, flags the reply straight away and offers to add a note.

Flagging is optional. You can make cards for any idea in your graph.

### 1. Choose ideas

Open **Anki Bridge** from the LearnHarness sidebar. The **Make cards** tab has three steps, top to bottom.

Under **Ideas from**, pick a session or your whole graph. **Make cards** in the session bar takes you straight to that session. In a session, pending reply flags start checked. In the whole graph, you can see pending requests from all sessions, but none start checked.

Use **Include request** to send a flag's note with its group of ideas. To write about one idea without the note, turn off the request and tick the idea itself.

Once the writer satisfies a flag request, it stops being included by default. You can still select it again or tick an idea on its own. **Select ideas without cards** ticks ideas in the current view that have none, up to 1,000. To leave an idea out of future writing, choose **Don't make cards for this idea** from its menu.

![Choose ideas in the heat engines session. A reply flag groups seven candidates under a note about temperatures. Include request is checked and the checkboxes for picking ideas separately are clear.](docs/images/readme/choose-ideas.png)

### 2. Write cards

Tick the card types you want and set the most cards per idea. Use the **Cloze cards** slider to choose Off, Writer chooses, or Prefer cloze for Fact and Equation cards. **See examples** shows a sample card for each type.

A blank model picker now uses LearnHarness's strong model and its reasoning level. This can cost more than the cheap model used in earlier versions. To keep using the cheap model, select it here. If your model supports adjustable reasoning, you can choose the level.

Press **Write cards** to see an estimate: the number of model calls, the most cards it can write, a cost estimate when the model has pricing, and any ideas it will skip. The model is only called when you press **Start writing**.

Writing runs in the background. If a run is cancelled or a batch fails, cards from finished batches are kept, and **Retry the rest** makes a new estimate for the remaining ideas.

![Write cards with a blank picker for the strong model, Fact and Equation selected, a limit of two cards per idea and Prefer cloze selected.](docs/images/readme/write.png)

### 3. Review and send

Each draft shows its front, back and optional extra field, with maths and code rendered. Open **Idea when this card was written** to compare a card with its source. Edit, drop or approve cards one at a time, or approve all drafts once you've read them. Click **Approved** to return an unsent card to Draft. You can also write a card by hand from the **More** menu. If Anki Bridge is open in two places and a card changes in one, **Approve**, **Save** and **Drop** in the other refuse the old version, change nothing and show the current card. An open editor keeps your typing so you can copy it.

Use **Regenerate** to ask for a different version of one unsent draft. Add an instruction if you know what needs to change. Before the rewrite is queued, a dialog shows the model and its estimated cost. The rewrite keeps that model, your card types, Cloze setting and Writer notes, even if you change them while it waits. If you edit other cards for the idea in the meantime and the request grows by more than a quarter, the rewrite stops before calling the model and asks you to queue it again. You can queue another rewrite while the first runs. The original stays put and can't be sent until you accept the replacement or keep the original. **Write anyway** on a skipped rewrite shows the cost again and reuses that rewrite's model and settings.

Review flags possible repeats so you can compare the two cards. If the writer skips an idea or a rewrite because an earlier bridge card already covers it, use **Write anyway** to ask for one draft. **Dismiss** clears a skipped idea from Review without writing it. Repeat warnings don't block sending.

Dropping a draft leaves the idea available for future writing. When you drop the last draft for an idea without cards, Review offers **Don't make cards for this idea** as a separate action.

Pick a deck or type a new one, check the tags and press **Send to Anki**. The deck and tag fields suggest names from your Anki collection, and the tags start from a template you set in settings. A green panel confirms what was sent, and **Show in Anki** opens the cards in Anki's browser. Before the first note, a send checks every note type the batch needs, so a renamed or broken type stops it before anything reaches Anki. If a send stops partway, the message counts the cards sent, unconfirmed and not sent.

#### Download a package instead

**Download .apkg** saves the approved cards as a package with the same fields, formatting, tags and note type as a send. It needs a deck name but not AnkiConnect, so Anki can be closed. Open the file with Anki or use **File → Import**.

After importing, press **Mark as imported** in the download panel so Anki Bridge won't package them again, it counts the cards as in Anki for any paired profile. Anki decides how to match an imported package with your collection so importing can add duplicates of cards you sent directly, or update notes from an earlier package of the same cards, including edits you made to them in Anki.

## Card types

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/readme/card-types-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/images/readme/card-types-light.png">
  <img src="docs/images/readme/card-types-light.png" alt="One idea, Carnot efficiency, and six example cards written from it. Fact and Equation are marked default. Why and Steps are marked Write step. Apply and Contrast are marked Settings. Each card has a sample question and answer.">
</picture>

| Type | What it asks you to do | Where to turn it on |
| --- | --- | --- |
| Fact | Remember a definition, unit, prefix or other fact | On by default |
| Equation | Recall a formula or relation | On by default |
| Why | Explain why a result holds | Write step |
| Steps | Recall the next step in a method you carry out | Write step |
| Apply | Pick the rule or method that fits a new situation | Settings, under **More card types** |
| Contrast | Tell apart two ideas that are easy to mix up | Settings, under **More card types** |

The model only writes types that fit an idea. **Why** needs supporting ideas in the graph, and **Contrast** needs a similar neighboring idea. If the model can't write a useful card for an idea, it writes none and says why. It skips rote lookup values, such as the exact value of a constant, unless the lesson emphasises them or you ask for them with a flag, a flag note or your Writer notes.

## Check Anki reviews

Open the **Check Anki reviews** tab and press **Check Anki reviews**. Anki Bridge reads the review history of the notes it sent to your paired profile, and only when you press the button. It lists a topic when one of its cards has any of these:

- 3 or more lapses
- 2 or more Again presses in the last 30 days, counting reviews and relearning steps
- Anki's leech tag

Each topic lists its cards with their lapses, reviews, recent Again dates and deck. **Open session** goes to the session the idea came from, and **Show in Anki** opens the card. A topic on the list may mean the card is badly worded, not that you don't know it. Results stay in memory until you press **Clear results**, change the Anki address, key or profile, or close LearnHarness. They are not saved, added to your graph or sent to a model.

Tick topics individually or use **Select all topics** to tick every topic still in your graph. For longer lists, **Select first 64** ticks the first 64 available topics. Untick any you want to leave out, then press **Practise selected**. Anki Bridge starts a LearnHarness Practice session with those ideas attached and opens it, the same as picking them in **Practice → Pick nodes**. Type your first message there. Practice gets each idea's name and statement from your graph, not its review counts or cards. Nothing is preselected, and topics missing from your graph can't be ticked.

![Two review results. Refrigerator coefficient of performance is ticked, Michaelis constant is unticked and Practise selected shows one topic.](docs/images/readme/topics.png)

## Install

> [!NOTE]
> Download the `anki-bridge-v*.zip` install archive from the [latest release](https://github.com/Singh-Mehtab/learnharness-anki-bridge/releases/latest).

### What you need

- [LearnHarness](https://github.com/amosblomqvist/learnharness) with community plugin API v1. Tested on 0.6.1 on macOS. Later versions are untested.
- A model set up in LearnHarness, for writing cards. Choosing ideas, estimating cost and sending make no model calls. Writing cards uses your provider's quota.
- For sending and checking Anki reviews, Anki Desktop 26.08 or later with the [AnkiConnect](https://git.sr.ht/~foosoft/anki-connect) add-on, running while you use them. Tested with AnkiConnect 26.10.11.0 and 26.11.15.0. Builds without `getActiveProfile` are refused, because the plugin uses it to check it is writing to the right profile. **Download .apkg** works without AnkiConnect.
- To build the zip yourself, Node.js 23.6 or later, npm and the `zip` command. You don't need these to install a prebuilt zip.

### Steps

1. In LearnHarness, open **Settings → Community plugins** and copy the plugins folder path. Quit LearnHarness completely. 
2. If the plugins folder already contains `anki-bridge`, stop and follow the upgrade steps below. Otherwise, extract the install zip outside the plugins folder.
3. Open any folder created by your extractor. Move the inner `anki-bridge` folder into the plugins folder. Check that the manifest is at `<plugins folder>/anki-bridge/dist/manifest.json`, with no version-named folder above `anki-bridge`.
4. Start LearnHarness, enable **Anki Bridge** under Community plugins, and open it from the sidebar.

To upgrade, quit LearnHarness, privately back up `anki-bridge/data/`, then replace only `anki-bridge/dist/`. Do not merge folders or replace the whole `anki-bridge` folder. The `data/` folder holds your drafts, flags, send history and any saved API key. The [install guide](docs/install.md) has the full upgrade, rollback and troubleshooting steps.

> [!WARNING]
> Make sure the file you put in the plugin folder is `anki-bridge` and not a version-named outer folder.

### Connect to Anki

Skip this if you only want to download packages. Otherwise, open Anki on the profile you want cards in.

1. In **Settings → Anki Bridge**, check the AnkiConnect address. The default is `http://127.0.0.1:8765`. Add an API key if you set one in AnkiConnect.
2. If you changed the address or key, press **Save**. Then press **Test connection**.
3. Press **Use the open profile**, check the profile name, and confirm with **Use this profile**.

From then on, the plugin checks the profile before every send and review check, and stops if a different one is open.

## What goes where

| | What | When |
| --- | --- | --- |
| To your model | The chosen ideas, linked ideas, source excerpts, flag notes, Writer notes, and up to six recent cards per idea. The writer can also see up to three similar cards made by Anki Bridge across all decks, plus a limited set of drafts from earlier requests in the same run. For a rewrite it also sees the draft and your optional instruction. | When you start writing, regenerate a draft, or ask the writer to write anyway |
| Written to Anki | Approved cards as new `LearnHarness Basic` or `LearnHarness Cloze` notes, with source labels and delivery IDs. A send creates the deck and note types it needs if they are missing. | When you press **Send to Anki** |
| Changed in Anki on request | Missing fields, styling and templates for the selected LearnHarness note type | Only when you confirm a repair or reset in Settings |
| Read from Anki | The open profile, deck names and tags, the note type, and the notes Anki Bridge sent, to check they still exist | Profile, decks and tags when **Make cards** is first shown. The rest when you send, when you run a check from the **More** menu, and when LearnHarness starts with an unconfirmed send. |
| Read for review checks | Lapses, reviews, review logs, fields, tags, deck and suspended status of the notes Anki Bridge sent to the paired profile | Only when you press **Check Anki reviews** |
| Sent to LearnHarness | The name and statement of each idea you ticked, to start a Practice session | When you press **Practise selected** |
| Saved to a file | Approved cards, their source names and their Anki Bridge and LearnHarness IDs, in an `.apkg` package | When you press **Download .apkg**. Neither Anki nor your model is contacted. |
| Never changed | Existing note content, scheduling and review history | Never |

If you set an API key, it goes with every AnkiConnect request. By default each note also gets the tags `learnharness` and `learnharness::kind::<type>`, so you can find plugin cards in Anki. Contrast cards use the type name `discriminate`. You can turn these tags off in settings. Drafts, flags and send records stay in the plugin's own data folder inside LearnHarness. Your LearnHarness graph and existing sessions are read, never changed. **Practise selected** creates a new Practice session.

## Limitations

- Use Basic front-and-back notes or single-blank Cloze notes. Choose a Cloze preference in Write for Fact and Equation drafts. Reversed and type-in cards are not supported.
- Images and Mermaid diagrams cannot go in cards.
- Card quality depends on your model, so check every draft. The writer was tuned mostly on physics lectures. Since 1.0.0 it has also been run on small hand-written biology, humanities, logic and programming fixtures, but those are cleaner than real lessons and only 25 ideas were compared blind, with no clear winner. See [card-quality evidence](docs/development.md#card-quality-evidence).
- Versions up to 0.9.0 were tested in daily use on macOS with LearnHarness 0.6.1, a live model and Anki, including importing downloaded packages. Version 1.0.0 has passed automated tests but has not yet been run with LearnHarness, a live model or Anki. Windows and Linux have not been tested.
- Sending and review checks need Anki Desktop open with AnkiConnect. Don't switch Anki profiles during a send, because AnkiConnect cannot check the profile and write in a single step.
- An optional AnkiConnect API key is stored in plain text in the plugin's data folder.
- **Practise selected** sends the same request as LearnHarness's own Pick nodes. The plugin API has no documented way to start a session, so a future LearnHarness update could break it. If that happens, Anki Bridge shows an error and you can pick the ideas in **Practice → Pick nodes** instead. Tested with LearnHarness 0.7.0.

## Roadmap

- Test on Windows and on newer LearnHarness versions.
- Check card quality on subjects the writer was not tuned on.

## Questions

**Does this replace the built-in Flashcards plugin?** No. Flashcards schedules reviews inside LearnHarness. Anki Bridge hands cards to Anki and lets Anki schedule them. The two share no data and can both be enabled.

**What happens if I edit a card in Anki?** Your edit stays. The plugin never updates a note after sending it, though re-importing a downloaded package can, depending on Anki's import settings. If you write more cards for an idea, the model sees up to six recent cards Anki Bridge made for it, as the plugin stored them, and tries new angles. It does not see edits made in Anki.

**What if a send is interrupted?** The plugin records each card before adding its note. When LearnHarness starts again, the plugin looks for those cards in Anki itself and marks each one sent or failed. If Anki wasn't open on the paired profile, reconnect to the same address and profile, then use **Check unconfirmed sends** in the **More** menu. Use **Retry send** only on cards marked failed. If the check itself fails, leave those cards alone and try the check again later.

**Where do I report a bug or suggest something?** Open an [issue](https://github.com/Singh-Mehtab/learnharness-anki-bridge/issues). Include your LearnHarness, Anki and AnkiConnect versions and your operating system. Don't paste your API key or private notes.

**Is it affiliated with Anki or LearnHarness?** No. It is an unofficial community plugin.

## Development

See [docs/development.md](docs/development.md) for setup, tests and the card-quality bench, and [CHANGELOG.md](CHANGELOG.md) for version history. The README images are made from synthetic data. Their sources are in [docs/images/readme/src](docs/images/readme/src).

## Credits and license

The card writer adapts card-kind and prompt rules from [Twig](https://github.com/amoghu1s1/twig), from LearnHarness's core Flashcards plugin, and from the LearnHarness recall-cards proposal in [PR #447](https://github.com/amosblomqvist/learnharness/pull/447), all AGPL-3.0. The `.apkg` layout follows [genanki](https://github.com/kerrickstaley/genanki) (MIT). The development SDK types and local install script come from LearnHarness. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Anki Bridge is licensed under [AGPL-3.0](LICENSE).
