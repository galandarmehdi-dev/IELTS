# Writing exams for the converter (Full exam = 3 HTML files)

Written from the converter source (`assets/js/converter/examParser.mjs`, `examAdapter.mjs`, `converterUi.mjs`, `src/importedExams.mjs`). Admin page: ieltsmock.org/admin/exam-converter/ → **Full exam** panel.

## The basics

- A full exam is **three separate `.html` files**: one Listening, one Reading, one Writing. Drop each into its own slot. (`.zip` is only for the batch importer of single Listening/Reading/Writing tests, not for Full exam.)
- Plain HTML. No scripts run; `<script>`, `<style>`, `<iframe>`, `<button>`, `<select>`, `<textarea>`, `<svg>` are ignored. UTF-8.
- Give the exam a title in the panel, save as draft, then publish under **Saved exams**.
- The parser is deterministic (no AI). The wording of the instruction line decides the question type, so keep standard IELTS wording.
- After loading, fix everything flagged red (errors) and read the yellow warnings.

## What the converter decides by itself

| Thing | How it is detected |
|---|---|
| Listening vs Reading | file has an `<audio>` tag = Listening, otherwise Reading |
| Where the answer key starts | an `<input ... bg_collapse_expand>` element, or the last heading/text that is exactly `Answers` / `Answer key` |
| Question groups | a line starting `Questions 1-5` (also `Questions 1 to 5`, `1 and 2`, `1–5`, `Question 7`), optionally preceded by `Part 2:` / `Section 2` |
| Question type | words in the instruction line (table below) |
| Expected size | 40 questions, 4 parts (Listening) or 3 passages (Reading). Anything else gives a warning |

## 1. Listening file

```html
<audio controls><source src="https://audio.ieltsmock.org/Test12.mp3" type="audio/mpeg"></audio>

<p><strong>Part 1: Questions 1-10</strong><br>
Complete the notes below. Write <strong>ONE WORD AND/OR A NUMBER</strong> for each answer.</p>
<p><strong>Children's Engineering Workshops</strong></p>   <!-- bold short line = title of the group -->
<p>• Create a cover for an (1) <input type="text"> so they can drop it.<br>
• Build the tallest (2) ........ using card.</p>

<p><strong>Part 2: Questions 11-14</strong><br>Choose the correct letter, A, B or C.</p>
<p>11. Stevenson's was founded in<br>
<input type="checkbox"> <strong>A</strong> 1923<br>
<input type="checkbox"> <strong>B</strong> 1924<br>
<input type="checkbox"> <strong>C</strong> 1926</p>

<!-- Part 3 and Part 4 the same way -->

<input type="hidden" bg_collapse_expand="x" value="x">
<p>1. Egg<br>2. Tower<br>3. Car<br>11. C<br>...<br>21. C, E<br>22. C, E</p>
```

Rules:
- **Audio**: an `<audio>` with `<source src>`, `src`, or an `<a href>` inside. Use a full `https://` link on **audio.ieltsmock.org** (or the Supabase storage host). Relative links or other hosts need the file uploaded in the "Audio and images" table, or the source-site URL entered.
- Each part starts with a line `Part N: Questions a-b`. The part number must be in the line (Listening starts a new part on `Part N` / `Section N`).
- Numbering runs 1-40 across the four parts (1-10, 11-20, 21-30, 31-40).
- A group's first line is the header, then the instruction, then the items.

## 2. Reading file

```html
<h2>Reading Passage 1</h2>          <!-- or a heading with the passage title; a plain line "Reading Passage 1" also works -->
<h3>To Bee or Not to Bee?</h3>
<p><strong>A</strong> First paragraph text ...</p>
<p><strong>B</strong> Second paragraph text ...</p>

<p><strong>Questions 1-5</strong><br>
Do the following statements agree with the information given in Reading Passage 1?<br>
In boxes 1-5 on your answer sheet, write TRUE if the statement agrees with the information, FALSE if ..., NOT GIVEN if ...</p>
<p>1. The statement text.</p>
<p>2. The statement text.</p>

<p><strong>Questions 6-9</strong> ... Reading Passage 2 starts after the last group of passage 1 ...</p>

<input type="hidden" bg_collapse_expand="x" value="x">
<p>1. TRUE<br>2. NOT GIVEN<br>6. iv<br>10. B<br>14. C, E</p>
```

Rules:
- Three passages. A new passage starts at a heading (`<h1>`–`<h6>`) after question groups, or at a line `Reading Passage N`.
- Label paragraphs with a bold letter at the start (`<strong>A</strong>` then text) or plain `A text` in sequence. This matters for matching information and headings.
- Passage text must be long (over 200 characters) or you get a "short passage" warning.
- Reading numbering is 1-40 (13/13/14 is normal).
- "Cambridge IELTS Tests ..." boilerplate lines between passages are ignored automatically.

## 3. Question types (what the instruction must say)

| Type | Instruction must contain | Items must look like | Answer in key |
|---|---|---|---|
| True/False/Not Given | `TRUE ... FALSE ... NOT GIVEN` | `1. statement` | TRUE / FALSE / NOT GIVEN (T/F/NG accepted) |
| Yes/No/Not Given | `YES ... NO ... NOT GIVEN` | `1. statement` | YES / NO / NOT GIVEN |
| Matching information | `which paragraph` / `information ... paragraph` | `1. statement` (letters A-H come from the passage labels) | letter |
| Matching headings | `List of Headings` / `matching headings` | a list `i. heading`, `ii. heading`... (roman, in order, at least 3), then `1. Paragraph B` | roman, e.g. `iv` |
| Matching sentence endings | `sentence endings` / `...with the correct ending` | `1. start of sentence` + options `A. ending` | letter |
| Matching features | `match each` / `look at the following` / `classify` / `from the box` | `1. item` + options `A. ...` | letter |
| Multiple choice | `Choose the correct letter` / `Choose A, B or C` | `11. stem` then lines `A ...`, `B ...`, `C ...` (letters in order, checkbox/radio optional) | letter |
| Choose TWO/THREE | `Choose TWO letters` / `Choose THREE answers` + options | options `A..E`, one range of questions, e.g. 21-22 | `C, E` on each question |
| Summary / note / form / sentence / table completion | the words `summary`, `notes`, `form`, `sentences`, `table` | text with blanks (below) | the word(s) |
| Short answer | `short answer` / `Answer the questions` | `1. question` with blank | word(s) |
| Summary with word bank | `using the list of words` / `from the list` + options | blanks + `A. word` list | letter |
| Flow chart | `flow-chart` | blanks | word(s) |
| Map / plan / diagram labelling | `Label the map/plan/diagram` + image | image with numbers, or `1. label` lines | letter (if the instruction says "write the correct letter") else word(s) |

If the type cannot be recognised it is guessed and flagged "type uncertain"; you can force the type in the review screen.

### Blanks
A blank is any of: `<input type="text">`, three or more dots/ellipsis `........` / `…`, or `____`. Put the **question number just before it**: `(1) ........` or `1 ........`. Several gaps for one number are allowed, but the answer key is a single entry (warning "multi gap").

### Word limits
`ONE WORD ONLY`, `NO MORE THAN TWO WORDS`, `ONE WORD AND/OR A NUMBER` are read and checked against the answer key (warning if an answer is longer).

## 4. Answer key

After the key marker, one answer per line:

```
1. Egg
2. Tower
6. Movie / film         <- alternatives separated by /
7. (the) bridge         <- text in brackets is optional
21. C, E                <- multiple letters
5-6 B, D                <- a range gives the same answer to each number
```
- `1.`, `1)` or `1:` all work. A numbered list `<ol start="1">` is accepted as a fallback.
- A question with no answer gives a warning; two different answers for one number give a conflict warning.
- Letters A-O; headings in lower-case roman (i-xv).
- **Choose TWO** questions: the Reading player marks each box separately, so students must enter the letters in ascending order (warning shown).

## 5. Writing file

```html
<p><strong>Task 1:</strong> The line graph shows how much money overseas visitors spent in the UK from 1980 - 2010 and the pie charts show the reasons for their visits.</p>
<p>Summarise the information by selecting and reporting the main features, and make comparisons where relevant.</p>
<p>Write at least 150 words.</p>
<p><img src="https://audio.ieltsmock.org/task1-graph.png" alt=""></p>

<p><strong>Task 2:</strong> Countries should buy goods made at home rather than imported products, even if they cost more. To what extent do you agree or disagree?</p>
<p>Write at least 250 words.</p>
```

- Lines must start with `Task 1:` and `Task 2:` (`Task 1.` / `Task 1 -` also work; bold is fine). If the labels are missing, it splits at the first "Write at least N words" and warns.
- `Write at least 150 words` / `250 words` sets the minimums (defaults 150 and 250).
- The Task 1 image goes after the Task 1 text, as `<img src="https://...">`. Hosts the site accepts: audio.ieltsmock.org, static.wixstatic.com, www.ieltsbuddy.com, ieltscity.vn, practicepteonline.com, the Supabase storage host, lh3.googleusercontent.com (or upload it in the "Audio and images" table). A Task 1 that mentions a graph/chart/table/map/process but has no image gets a warning. Images in Task 2 are ignored.
- "You should spend about 20/40 minutes" is added automatically if you do not write it.
- Task 1 type (Bar chart, Pie chart, Line graph, Table, Map, Process, Diagram, Letter, Report...) and Task 2 type (Opinion essay, Discussion essay, Advantages and disadvantages, Problem and solution, Essay) are guessed from the text and can be changed in the review screen. Writing needs no answer key.

## 6. What blocks saving or publishing

Errors (red): no answer key, no questions recognised, listening with no audio, Task 1 or Task 2 missing, a missing slot, wrong skill in a slot, no title, unusable Task 1 image URL, an unlisted audio/image host. Everything else is a warning and the exam can still be published after review.

## Quick checklist before you drop the files

1. Listening: audio link first, `Part N: Questions a-b` for four parts, numbers 1-40.
2. Reading: three headings/passages, bold paragraph letters, `Questions a-b` headers, numbers 1-40.
3. Standard IELTS instruction wording (it decides the type).
4. Blank = `<input>` or `.......` with the number in front.
5. Answer key after a `bg_collapse_expand` input or an `Answers` heading, one `n. answer` per line.
6. Writing: `Task 1:` + image + `Write at least 150 words`, `Task 2:` + `Write at least 250 words`.
