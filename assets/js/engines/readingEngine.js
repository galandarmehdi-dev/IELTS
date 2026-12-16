/* assets/js/engines/readingEngine.js */
(function () {
  "use strict";

  const UI = () => window.IELTS.UI;
  const S = () => window.IELTS.Storage;
  const R = () => window.IELTS.Registry;
  const Modal = () => window.IELTS.Modal;
  const Auth = () => window.IELTS?.Auth;

  function isAdminView() {
    try {
      return window.IELTS?.Access?.isAdmin?.() === true;
    } catch (e) {
      return false;
    }
  }

  function clearNodeChildren(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function appendReviewValueRow(parent, className, label, value) {
    const row = document.createElement("div");
    row.className = className;

    const labelEl = document.createElement("span");
    labelEl.textContent = label;
    row.appendChild(labelEl);

    const valueEl = document.createElement("b");
    valueEl.textContent = value;
    row.appendChild(valueEl);

    parent.appendChild(row);
  }

  function showNotice(message, title = "Reading") {
    if (Modal()?.showModal) {
      Modal().showModal(title, message, { mode: "confirm" });
      return;
    }
    console.warn(`[${title}] ${message}`);
  }

  async function submitReadingPracticeAttempt({ activeTestId, launchContext, payload }) {
    const scopeValue = String(launchContext?.partId || "").trim().toLowerCase();
    return window.IELTS?.Practice?.submitObjectiveSection?.("reading", {
      activeTestId,
      scopeValue,
      answers: payload?.answers || {},
      submittedAt: payload?.submittedAt || new Date().toISOString(),
      reason: payload?.reason || "Reading section finished.",
    });
  }

  function startReadingSystem() {
    if (window.__IELTS_READING_INIT__) return;
    window.__IELTS_READING_INIT__ = true;

    const $ = UI().$;

    // SETTINGS
    const ACTIVE_TEST_ID = R().getActiveTestId?.() || R().TESTS?.defaultTestId || "ielts1";
    const LAUNCH_CONTEXT = R().getLaunchContext?.() || null;
    const TEST_ID = (R().getScopedReadingTestId?.(ACTIVE_TEST_ID)) || (R().getTestConfig?.(ACTIVE_TEST_ID)?.readingTestId) || R().TESTS.readingTestId;
    const DURATION_MINUTES = 60;
    const REVIEW_MODE = !!(LAUNCH_CONTEXT && (LAUNCH_CONTEXT.mode === "section" || LAUNCH_CONTEXT.mode === "practice"));

    // TIMER/STATE
    let remainingSeconds = DURATION_MINUTES * 60;
    let timerInterval = null;
    let deadlineAt = 0;

    const storageKey = (suffix) => `${TEST_ID}:${suffix}`;
    const reviewStorageKey = (suffix) => storageKey(`review:${suffix}`);
    const deadlineStorageKey = storageKey("deadlineAt");

    let hasSubmittedReading = S().get(storageKey("submitted"), "false") === "true";
    let hasTransitionedToWriting = false;

    const PARTS = ["part1", "part2", "part3"];
    let activePart = String(LAUNCH_CONTEXT?.partId || "part1");
    const SPLIT_KEY = "IELTSPREF:readingSplitPct";
    let lastReviewRows = S().getJSON(reviewStorageKey("rows"), []) || [];
    let lastReviewRevealed = S().get(reviewStorageKey("revealed"), "false") === "true";

    function applySplitPercent(value) {
      const container = $("container");
      const passage = $("passage");
      const questions = $("readingQuestions") || document.querySelector(".questions");
      if (!container || !passage || !questions) return;
      const pct = Math.max(30, Math.min(70, Number(value) || 50));
      passage.style.flexBasis = `${pct}%`;
      questions.style.flexBasis = `${100 - pct}%`;
      try { localStorage.setItem(SPLIT_KEY, String(pct)); } catch (e) {}
    }

    function initReadingSplitter() {
      const container = $("container");
      const splitter = $("readingSplitter");
      if (!container || !splitter || splitter.dataset.bound === "1") {
        const saved = localStorage.getItem(SPLIT_KEY);
        if (saved) applySplitPercent(saved);
        return;
      }
      splitter.dataset.bound = "1";

      const updateFromClientX = (clientX) => {
        const rect = container.getBoundingClientRect();
        if (!rect.width) return;
        const pct = ((clientX - rect.left) / rect.width) * 100;
        applySplitPercent(pct);
      };

      const stopDrag = () => {
        splitter.classList.remove("dragging");
        document.body.style.userSelect = "";
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", stopDrag);
      };

      const onMove = (e) => updateFromClientX(e.clientX);

      splitter.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        splitter.classList.add("dragging");
        document.body.style.userSelect = "none";
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", stopDrag);
      });

      splitter.addEventListener("keydown", (e) => {
        const saved = Number(localStorage.getItem(SPLIT_KEY) || 50);
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          applySplitPercent(saved - 2);
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          applySplitPercent(saved + 2);
        }
      });

      applySplitPercent(localStorage.getItem(SPLIT_KEY) || 50);
    }

    let PART1_PASSAGE_TEXT = `
The Life of Sir Isaac Newton

A. Isaac Newton was born on January 4, 1643, in Lincolnshire, England. The son of a farmer, who died three months before he was born, Newton spent most of his early years with his maternal grandmother after his mother remarried. Following an education interrupted by a failed attempt to turn him into a farmer, he attended the King’s School in Grantham before enrolling at the University of Cambridge’s Trinity College in 1661, where he soon became fascinated by the works of modern philosophers such as René Descartes. When the Great Plague shut Cambridge off from the rest of England in 1665, Newton returned home and began formulating his theories on calculus, light and color, his farm the setting for the supposed falling apple that inspired his work on gravity.

B. Newton returned to Cambridge in 1667. He constructed the first reflecting telescope in 1668, and the following year he received his Master of Arts degree and took over as Cambridge’s Professor of Mathematics. In 1671 he was asked to give a demonstration of his telescope to the Royal Society of London in 1671, the same year he was elected to the prestigious Society. The following year, fascinated with the study of light, he published his notes on optics for his peers. Through his experiments, Newton determined that white light was a composite of all the colors on the spectrum, and he asserted that light was composed of particles instead of waves. His methods were heavily criticized by established Society member Robert Hooke, who was also unwilling to compromise again with Newton’s follow-up paper in 1675. Known for his temperamental defense of his work, Newton engaged in heated correspondence with Hooke before suffering a nervous breakdown and withdrawing from the public eye in 1678. In the following years, he returned to his earlier studies on the forces governing gravity.

C. In 1684, English astronomer Edmund Halley paid a visit to the reclusive Newton. Upon learning that Newton had mathematically worked out the elliptical paths of celestial bodies, such as the movement of the planets around the sun, Halley urged him to organize his notes. The result was the 1687 publication of “Philosophiae Naturalis Principia Mathematica” (Mathematical Principles of Natural Philosophy), which established the three laws of motion and the law of universal gravity. Principia made Newton a star in intellectual circles, eventually earning him widespread acclaim as one of the most important figures in modern science.

D. As a now influential figure, Newton opposed King James II’s attempts to reinstate Catholic teachings at English Universities, and was elected to represent Cambridge in Parliament in 1689. He moved to London permanently after being named warden of the Royal Mint in 1696, earning a promotion to master of the Mint three years later. Determined to prove his position wasn’t merely symbolic, Newton moved the pound sterling from the silver to the gold standard and sought to punish forgers.

E. The death of Hooke in 1703 allowed Newton to take over as president of the Royal Society, and the following year he published his second major work, “Opticks.” Composed largely from his earlier notes on the subject, the book detailed Newton’s experiments with refraction and the color spectrum, and also contained his conclusions on such matters as energy and electricity. In 1705, he was knighted by Queen Anne of England.

F. Around this time, the debate over Newton’s claims to originating the field of calculus, the mathematical study of change, exploded into a nasty dispute. Newton had developed his mathematical concept of ‘fluxions’ (differentials) in the mid-1660s to account for celestial orbits, though there was no public record of his work. In the meantime, German mathematician Gottfried Leibniz formulated his own theories and published them in 1684. As president of the Royal Society, Newton oversaw an investigation that ruled his work to be the founding basis of the field, but the debate continued even after Leibniz’s death in 1716. Researchers later concluded that both men likely arrived at their conclusions independent of one another.

G. Newton was also obsessed with history and religious doctrines, and his writings on those subjects were collected into multiple books that were published after his death. Having never married, Newton spent his later years living with his niece at Cranbury Park, near Winchester, England. He died on March 31, 1727, and was buried in Westminster Abbey. A giant even among the brilliant minds that drove the Scientific Revolution, Newton is remembered as an extraordinary scholar, inventor and writer. His theories about the movement of bodies in the solar system transformed our understanding of the universe and his precise methodology helped to give birth to what is known as the scientific method. Although his theories of space-time and gravity were eventually superseded by those of Einstein his work remains the foundation stone of modern physics was built.
`.trim();

    // =========================
    // PART 1 / 2 / 3 (UNCHANGED)
    // =========================

    const PART1 = {
      id: "part1",
      title: "Part 1",
      renderQuestions: (answers) => {
        const HEADINGS_TASK = {
          title: "Questions 1–6",
          instructions: [
            "The text has seven paragraphs labelled A–G.",
            "Choose the correct headings for paragraphs B–G from the list of headings below.",
            "Write the correct number, i–ix, in the gaps.",
          ],
          listTitle: "List of Headings",
          headings: [
            { value: "i", label: "Continued breakthroughs in research" },
            { value: "ii", label: "Competing claims of originality" },
            { value: "iii", label: "The early years of Sir Isaac Newton" },
            { value: "iv", label: "The legacy of an exceptional mind" },
            { value: "v", label: "Routine life at a 17th century university" },
            { value: "vi", label: "Heated academic disputes" },
            { value: "vii", label: "A new venture" },
            { value: "viii", label: "His crowning achievement" },
            { value: "ix", label: "A controversial theory about planets" },
          ],
          example: { paragraph: "Paragraph A", value: "iii" },
          questions: [
            { q: 1, paragraph: "Paragraph B" },
            { q: 2, paragraph: "Paragraph C" },
            { q: 3, paragraph: "Paragraph D" },
            { q: 4, paragraph: "Paragraph E" },
            { q: 5, paragraph: "Paragraph F" },
            { q: 6, paragraph: "Paragraph G" },
          ],
        };

        const SHORT_Q = {
          title: "Questions 7–8",
          instructions: [
            "Answer the questions below.",
            "Choose NO MORE THAN TWO WORDS from the passage for each answer.",
            "Write your answers in the gaps.",
          ],
          questions: [
            { q: 7, text: "With which scientific organization was Newton associated for much of his career?" },
            { q: 8, text: "With whom did Newton live as he got older?" },
          ],
        };

        const NOTES = {
          title: "Questions 9–13",
          instructions: [
            "Complete the notes below.",
            "Choose ONE WORD from the passage for each answer.",
            "Write your answers in the gaps.",
          ],
          boxTitle: "Sir Isaac Newton’s achievements",
        };

        const wrap = document.createElement("div");
        wrap.appendChild(renderHeadingsTask(HEADINGS_TASK, answers));
        wrap.appendChild(renderShortAnswerBlock(SHORT_Q, answers));
        wrap.appendChild(renderNotesBlock(NOTES, answers));
        return wrap;
      },
    };

    const PART2_PASSAGE_TEXT = `
The Geography of Antarctica

The continent of Antarctica makes up most of the Antarctic region. The Antarctic is a cold, remote area in the Southern Hemisphere encompassed by the Antarctic Convergence, an uneven line of latitude where cold, northward-flowing Antarctic waters meet the warmer waters of the world’s oceans. The whole Antarctic region covers approximately 20 percent of the Southern Hemisphere. Antarctica is the fifth-largest continent in terms of total area, larger than both Oceania and Europe. It is unique in that it does not have a native population. There are no countries in Antarctica, although seven nations claim different parts of it: New Zealand, Australia, France, Norway, the United Kingdom, Chile, and Argentina.

The Antarctic Ice Sheet dominates the region. It is the single piece of ice on Earth covering the greatest area. This ice sheet even extends beyond the continent when snow and ice are at their most extreme. The ice surface dramatically expands from about 3 million square kilometers (1.2 million square miles) at the end of summer to about 19 million square kilometers (7.3 million square miles) by winter. Ice sheet growth mainly occurs at the coastal ice shelves, primarily the Ross Ice Shelf and the Ronne Ice Shelf. Ice shelves are floating sheets of ice that are connected to the continent. Glacial ice moves from the continent’s interior to these lower-elevation ice shelves at rates of 10 to 1,000 meters (33-32,808 feet) per year.

Antarctica has numerous mountain summits, including the Transantarctic Mountains, which divide the continent into eastern and western regions. A few of these summits reach altitudes of more than 4,500 meters (14,764 feet). The elevation of the Antarctic Ice Sheet itself is about 2,000 meters (6,562 feet) and reaches 4,000 meters (13,123 feet) above sealevel near the center of the continent.

Without any ice, the continent would emerge as two distinct areas: a giant peninsula and archipelago of mountainous islands, known as Lesser Antarctica, and a single large landmass about the size of Australia, known as Greater Antarctica. These regions have different geologies; Greater Antarctica, or East Antarctica, is composed of older, igneous rocks whereas Lesser Antarctica, or West Antarctica, is made up of younger, volcanic rock. Lesser Antarctica, in fact, is part of the “Ring of Fire,” a tectonically active area around the Pacific Ocean. Tectonic activity is the interaction of plates on Earth’s crust, often resulting in earthquakes and volcanoes. Mount Erebus, located on Antarctica’s Ross Island, is the southernmost active volcano on Earth.

Antarctica has an extremely cold, dry climate. Winter temperatures along Antarctica’s coast generally range from -10° Celsius to -30° Celsius (14° Fahrenheit to -22° Fahrenheit). During the summer, coastal areas hover around 0°C (32°F) but can reach temperatures as high as 9°C (48°F). In the mountainous, interior regions, temperatures are much colder, dropping below -60°C (-76°F) in winter and -20°C (-4°F) in summer. In 1983, Russia’s Vostok Research Station measured the coldest temperature ever recorded on Earth: -89.2°C (-128.6°F). An even lower temperature was measured using satellite data taken in 2010: -93.2°C (-135.8°F)

Precipitation in the Antarctic is hard to measure. It always falls as snow. Antarctica’s interior is believed to receive only 50 to 100 millimeters (2-4 inches) of water (in the form of snow) every year. The Antarctic desert is one of the driest deserts in the world. The oceans surrounding Antarctica provide an important physical component of the Antarctic region. The waters surrounding Antarctica are relatively deep, reaching 4,000 to 5,000 meters (13,123 to 16,404 feet) in depth.

The Antarctic region has an important role in global climate processes. It is an integral part of the Earth’s heat balance. This balance, also called the energy balance, is the relationship between the amount of solar heat absorbed by Earth’s atmosphere and the amount deflected back into space. Antarctica has a larger role than most continents in maintaining Earth’s heat balance and ice is more reflective than land or water surfaces. As a result, the massive Antarctic Ice Sheet reflects a large amount of solar radiation away from Earth’s surface. As global ice cover (ice sheets and glaciers) decreases, the reflectivity of Earth’s surface also diminishes. This allows more incoming solar radiation to be absorbed by the Earth’s surface, causing an unequal heat balance linked to global warming, the current period of climate change.

Interestingly, NASA scientists have found that climate change has caused more ice to form in some parts of Antarctica. They say this is happening because of new climate patterns caused by this change, which in turn create a strong wind pattern called the ‘polar vortex.’ These kinds of polar winds lower temperatures in the Antarctic and have been building in strength in recent decades—as much as 15 percent since 1980. This effect is not seen throughout the Antarctic, however, and some parts are experiencing ice melt
`;

    const PART2 = {
      id: "part2",
      title: "Part 2",
      renderQuestions: (answers) => {
        const wrap = document.createElement("div");

        wrap.appendChild(
          renderSentenceGapsBlock(
            {
              title: "Questions 14–17",
              instructions: [
                "Answer the questions below.",
                "Choose NO MORE THAN TWO WORDS from the passage for each answer.",
                "Write your answers in the gaps.",
              ],
              items: [
                { q: 14, text: "Antarctica’s location far from other continents means that it is very", tail: "." },
                { q: 15, text: "Antarctica is alone among the continents in having no", tail: "." },
                { q: 16, text: "The Antarctic ice sheet holds the record as the largest", tail: " ice sheet on Earth." },
                { q: 17, leadingBlank: true, text2: "are blocks of ice connected to the Antarctic ice sheet." },
              ],
            },
            answers
          )
        );

        wrap.appendChild(
          renderTFNGBlock(
            {
              title: "Questions 18–21",
              instructions: [
                "Do the following statements agree with the information in the passage?",
                "Choose TRUE / FALSE / NOT GIVEN.",
                "Write your answers in the gaps.",
              ],
              items: [
                { q: 18, text: "Some of Antarctica’s mountains are popular with climbers." },
                { q: 19, text: "The temperature in Antarctica never rises above 0°C." },
                { q: 20, text: "Antarctica constitutes around one-fifth of the southern half of the world." },
                { q: 21, text: "Rain in Antarctica is rare but falls occasionally." },
              ],
            },
            answers
          )
        );

        wrap.appendChild(
          renderSummarySelectBlock(
            {
              title: "Questions 22–26",
              instructions: [
                "Complete the summary using the list of words, A–G, below.",
                "Choose the correct letter for each answer.",
                "Write your answers in the gaps.",
              ],
              summaryTitle: "Antarctica and the Changing Climate",
              summaryLines: [
                { text: "Antarctica plays an important role in regulating the Earth’s climate through the process of", blankQ: 22, tail: "." },
                { text: "", blankQ: 23, before: "", after: " is diverted away from the Earth by the huge Antarctic ice sheet." },
                { text: "As the size and", blankQ: 24, tail: " of the ice sheet have decreased," },
                { text: "", blankQ: 25, before: "", after: " has caused melting in some parts of the continent." },
                { text: "However, other areas of Antarctica have experienced falling temperatures in recent years, due to", blankQ: 26, tail: ", climate patterns leading to reduced temperatures." },
              ],
              optionsTitle: "List of Words",
              options: [
                { letter: "A", word: "reflectivity" },
                { letter: "B", word: "ice melt" },
                { letter: "C", word: "solar radiation" },
                { letter: "D", word: "polar vortex winds" },
                { letter: "E", word: "heat balance" },
                { letter: "F", word: "water surfaces" },
                { letter: "G", word: "global warming" },
              ],
            },
            answers
          )
        );

        return wrap;
      },
    };

    const PART3_PASSAGE_TEXT = `
Thinking, Fast and Slow

The idea that we are ignorant of our true selves surged in the 20th century and became common. It's still a commonplace, but it’s changing shape. These days, the bulk of the explanation is done by something else: the ‘dual-process’ model of the brain. We now know that we apprehend the world in two radically opposed ways, employing two fundamentally different modes of thought: ‘System 1’ and ‘System 2’. System 1 is fast; it's intuitive, associative and automatic and it can't be switched off. Its operations involve no sense of intentional control, but it's the "secret author of many of the choices and judgments you make" and it's the hero of Daniel Kahneman's alarming, intellectually stimulating book Thinking, Fast and Slow.

System 2 is slow, deliberate and effortful. Its operations require attention. (To set it going now, ask yourself the question "What is 13 x 27?"). System 2 takes over, rather unwillingly, when things get tricky. It's "the conscious being you call 'I'", and one of Kahneman's main points is that this is a mistake. You're wrong to identify with System 2, for you are also and equally and profoundly System 1. Kahneman compares System 2 to a supporting character who believes herself to be the lead actor and often has little idea of what's going on.

System 2 is slothful, and tires easily (a process called ‘ego depletion’) – so it usually accepts what System 1 tells it. It's often right to do so, because System 1 is for the most part pretty good at what it does; it's highly sensitive to subtle environmental cues, signs of danger, and so on. It does, however, pay a high price for speed. It loves to simplify, to assume WYSIATI (‘what you see is all there is’). It's hopelessly bad at the kind of statistical thinking often required for good decisions, it jumps wildly to conclusions and it's subject to a fantastic range of irrational cognitive biases and interference effects, such as confirmation bias and hindsight bias, to name but two.

The general point about our self-ignorance extends beyond the details of Systems 1 and 2. We're astonishingly susceptible to being influenced by features of our surroundings. One famous (pre-mobile phone) experiment centred on a New York City phone booth. Each time a person came out of the booth after having made a call, an accident was staged – someone dropped all her papers on the pavement. Sometimes a dime had been placed in the phone booth, sometimes not (a dime was then enough to make a call). If there was no dime in the phone booth, only 4% of the exiting callers helped to pick up the papers. If there was a dime, no fewer than 88% helped.

Since then, thousands of other experiments have been conducted, all to the same general effect. We don't know who we are or what we're like, we don't know what we're really doing and we don't know why we're doing it. For example, Judges think they make considered decisions about parole based strictly on the facts of the case. It turns out (to simplify only slightly) that it is their blood-sugar levels really sitting in judgment. If you hold a pencil between your teeth, forcing your mouth into the shape of a smile, you'll find a cartoon funnier than if you hold the pencil pointing forward, by pursing your lips round it in a frown-inducing way.

In an experiment designed to test the ‘anchoring effect’, highly experienced judges were given a description of a shoplifting offence. They were then ‘anchored’ to different numbers by being asked to roll a pair of dice that had been secretly loaded to produce only two totals – three or nine. Finally, they were asked whether the prison sentence for the shoplifting offence should be greater or fewer, in months, than the total showing on the dice. Normally the judges would have made extremely similar judgments, but those who had just rolled nine proposed an average of eight months while those who had rolled three proposed an average of only five months. All were unaware of the anchoring effect.

The same goes for all of us, almost all the time. We think we're smart; we're confident we won't be unconsciously swayed by the high list price of a house. We're wrong. (Kahneman admits his own inability to counter some of these effects.) For example, another systematic error involves ‘duration neglect’ and the ‘peak-end rule’. Looking back on our experience of pain, we prefer a larger, longer amount to a shorter, smaller amount, just so long as the closing stages of the greater pain were easier to bear than the closing stages of the lesser one.
`;

    const PART3 = {
      id: "part3",
      title: "Part 3",
      renderQuestions: (answers) => {
        const wrap = document.createElement("div");

        wrap.appendChild(
          renderMCQBlock(
            {
              title: "Questions 27–31",
              instructions: ["Choose the correct letter, A, B, C or D.", "Write your answers in the gaps."],
              items: [
                {
                  q: 27,
                  text: "The dual process model of the brain is",
                  choices: {
                    A: "The common practice of thinking about two things at the same time.",
                    B: "The conflicting impulses pushing the brain to make both more and less effort.",
                    C: "The feeling of liking and not liking something simultaneously.",
                    D: "The natural tendency to make sense of the world in two different ways.",
                  },
                },
                {
                  q: 28,
                  text: "System 2 takes charge of decision-making when",
                  choices: {
                    A: "When the brain needs a rest.",
                    B: "When more mental effort is required.",
                    C: "When a person feels excessively confident.",
                    D: "When a dangerous situation is developing.",
                  },
                },
                {
                  q: 29,
                  text: "‘Confirmation bias’ is an example of",
                  choices: {
                    A: "System 1 rushing to judgment.",
                    B: "System 1 making a careful judgment.",
                    C: "System 1 making a brave judgment.",
                    D: "System 1 judging a situation based on facts.",
                  },
                },
                {
                  q: 30,
                  text: "The main conclusion of the phone booth experiment was that",
                  choices: {
                    A: "People are more likely to help someone that they are attracted to.",
                    B: "People are more responsive to their environment than they realize.",
                    C: "People are more likely to be helpful if they think they will be rewarded.",
                    D: "People are generally selfish and will always do what is best for themselves.",
                  },
                },
                {
                  q: 31,
                  text: "The ‘anchoring effect’ is the process by which",
                  choices: {
                    A: "Decisions are made using a numerical system.",
                    B: "A subconscious factor may strongly influence our decision-making.",
                    C: "Decisions about prison sentences are made by rolling a dice.",
                    D: "We may emphasize certain factor too much in our decision-making.",
                  },
                },
              ],
            },
            answers
          )
        );

        wrap.appendChild(
          renderTFNGBlock(
            {
              title: "Questions 32–36",
              instructions: [
                "Do the following statements agree with the claims of the writer?",
                "Choose TRUE / NO / NOT GIVEN.",
                "Write your answers in the gaps.",
              ],
              customChoices: ["TRUE", "NO", "NOT GIVEN"],
              items: [
                { q: 32, text: "In general, humans have become less rational over the last 100 years." },
                { q: 33, text: "Most people lack a clear sense of their own personal identity." },
                { q: 34, text: "A person can train themselves to use System 2 most of the time." },
                { q: 35, text: "People who make important decisions should be made aware of the dual-process model." },
                { q: 36, text: "In most everyday situations, people are capable of making calm and rational decisions." },
              ],
            },
            answers
          )
        );

        wrap.appendChild(
          renderEndingsMatchBlock(
            {
              title: "Questions 37–39",
              instructions: [
                "Complete each sentence with the correct ending, A–E, below.",
                "Choose the correct letter for each answer.",
                "Write your answers in the gaps.",
              ],
              endings: {
                A: "feeling a certain way at the conclusion of an experience decides how we remember it.",
                B: "decision-making and judgments are made too quickly.",
                C: "having less energy means we are more likely to succumb to an irrational bias.",
                D: "being sensitive to one’s surroundings is a useful survival skill.",
                E: "wanting more food or drink may distract us from the decision we are making.",
              },
              items: [
                { q: 37, text: "In the course of evolutionary history System 1 has served humans well because" },
                { q: 38, text: "Low blood sugar or tiredness may be factors in decision making because" },
                { q: 39, text: "The ‘peak-end rule’ shows us that" },
              ],
            },
            answers
          )
        );

        wrap.appendChild(
          renderMCQBlock(
            {
              title: "Question 40",
              instructions: ["Choose the correct letter, A, B, C or D.", "Write your answer in the gap."],
              items: [
                {
                  q: 40,
                  text: "What is the writer’s primary purpose in writing this article?",
                  choices: {
                    A: "to introduce their own research to the general reader",
                    B: "to summarize and review a recently published book",
                    C: "to argue against a commonly-held theory",
                    D: "to encourage readers to question their own decision-making processes",
                  },
                },
              ],
            },
            answers
          )
        );

        return wrap;
      },
    };

    // =========================
    // UI HELPERS
    // =========================



    function getDynamicReadingParts() {
      try {
        const content = R()?.getActiveTestContent?.() || {};
        const parts = content?.reading?.parts;
        return Array.isArray(parts) && parts.length ? parts : null;
      } catch (e) {
        return null;
      }
    }

    function getFallbackPartConfig(partId) {
      if (partId === "part1") return { id: "part1", passageText: PART1_PASSAGE_TEXT, renderQuestions: PART1.renderQuestions };
      if (partId === "part2") return { id: "part2", passageText: PART2_PASSAGE_TEXT, renderQuestions: PART2.renderQuestions };
      return { id: "part3", passageText: PART3_PASSAGE_TEXT, renderQuestions: PART3.renderQuestions };
    }

    function getActivePartConfig() {
      const dynamicParts = getDynamicReadingParts();
      if (dynamicParts) {
        const found = dynamicParts.find((p) => String(p?.id || "") === String(activePart));
        if (found) return found;
      }
      return getFallbackPartConfig(activePart);
    }

    function getAvailablePartDescriptors() {
      const dynamicParts = getDynamicReadingParts();
      if (dynamicParts) {
        const descriptors = dynamicParts.map((part, index) => ({
          id: String(part?.id || `part${index + 1}`),
          label: String(part?.shortLabel || part?.title || `Part ${index + 1}`),
        }));
        if (LAUNCH_CONTEXT?.partId) {
          return descriptors.filter((part) => part.id === String(LAUNCH_CONTEXT.partId));
        }
        return descriptors;
      }
      const fallback = PARTS.map((id, index) => ({ id, label: `Part ${index + 1}` }));
      if (LAUNCH_CONTEXT?.partId) {
        return fallback.filter((part) => part.id === String(LAUNCH_CONTEXT.partId));
      }
      return fallback;
    }

    function renderOptionalHeadingsExample(panel, cfg) {
      if (!cfg || !cfg.example || !cfg.example.paragraph) return;
      const ex = document.createElement("div");
      ex.className = "answer-example";
      ex.innerHTML = `<b>Answer Example</b><br><b>${escapeHtml(String(cfg.example.paragraph))} - ${escapeHtml(String(cfg.example.value || ""))}</b>`;
      panel.appendChild(ex);
    }

    function renderMultiTextChoicesBlock(cfg, answers) {
      const panel = renderPanel(cfg.title, cfg.instructions);

      const box = document.createElement("div");
      box.className = "optionsBox";
      const grid = document.createElement("div");
      grid.className = "optionsGrid";
      (cfg.choices || []).forEach((choice) => {
        const cell = document.createElement("div");
        cell.className = "optCell";
        cell.innerHTML = `<b>${escapeHtml(String(choice.letter || ""))}</b> ${escapeHtml(String(choice.text || ""))}`;
        grid.appendChild(cell);
      });
      box.appendChild(grid);
      panel.appendChild(box);

      (cfg.items || []).forEach((item) => {
        const row = document.createElement("div");
        row.className = "sentenceRow";

        const qbox = document.createElement("div");
        qbox.className = "qbox";
        qbox.textContent = String(item.q);

        const right = document.createElement("div");
        right.style.flex = "1";

        const line = document.createElement("div");
        line.className = "sentenceLine";
        line.textContent = item.text || "";

        const input = document.createElement("input");
        input.className = "gapInput";
        input.type = "text";
        input.placeholder = "Type one letter";
        input.maxLength = 1;
        input.value = answers[item.q] ?? "";
        input.disabled = hasSubmittedReading;
        input.addEventListener("input", () => {
          if (hasSubmittedReading) return;
          const v = String(input.value || "").trim().toUpperCase().replace(/[^A-Z]/g, "").slice(0, 1);
          input.value = v;
          answers[item.q] = v;
          saveAnswers(answers);
        });

        right.appendChild(line);
        right.appendChild(input);
        row.appendChild(qbox);
        row.appendChild(right);
        panel.appendChild(row);
      });

      return panel;
    }

    function renderDynamicBlock(block, answers) {
      const type = String(block?.type || "");
      if (type === "headings") return renderHeadingsTask({ ...block, example: block.example || null }, answers);
      if (type === "shortAnswer") return renderShortAnswerBlock(block, answers);
      if (type === "sentenceGaps") return renderSentenceGapsBlock(block, answers);
      if (type === "tfng" || type === "ynng") return renderTFNGBlock(block, answers);
      if (type === "mcq") return renderMCQBlock(block, answers);
      if (type === "endingsMatch") return renderEndingsMatchBlock(block, answers);
      if (type === "summarySelect") return renderSummarySelectBlock(block, answers);
      if (type === "multiTextChoices") return renderMultiTextChoicesBlock(block, answers);

      const panel = renderPanel(block?.title || "Questions", block?.instructions || []);
      const p = document.createElement("p");
      p.textContent = "Unsupported question block.";
      panel.appendChild(p);
      return panel;
    }

    function injectStyles() {
      if (document.getElementById("readingStylesInjected")) return;
      const style = document.createElement("style");
      style.id = "readingStylesInjected";
      style.textContent = `
        .panel{border:1px solid var(--border);border-radius:16px;padding:14px;background:#fff;box-shadow:var(--shadow);margin-bottom:16px;}
        .task-title{font-weight:800;margin:0 0 10px;font-size:16px;}
        .task-instructions{color:var(--muted);font-size:13px;line-height:1.4;white-space:pre-line;margin:0 0 14px;}
        .headings-list-title{font-weight:800;margin:0 0 8px;}
        .headings-list{margin:0;padding-left:18px;line-height:1.55;}
        .headings-list li{margin:4px 0;}
        .answer-example{margin-top:10px;padding-top:10px;border-top:1px solid var(--border);font-size:14px;line-height:1.45;}
        .answer-example b{font-weight:900;}
        .qrows{margin-top:14px;display:flex;flex-direction:column;gap:12px;}
        .qrow{display:grid;grid-template-columns:38px 1fr 180px;gap:10px;align-items:center;}
        .qbox{width:34px;height:34px;border:1px solid var(--border);border-radius:8px;display:flex;align-items:center;justify-content:center;font-weight:900;background:#fff;flex:0 0 auto;}
        .qtext{font-weight:600;line-height:1.35;}
        .qselect{width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:12px;background:#fff;font-size:14px;}
        .sentenceRow{display:flex;gap:10px;align-items:flex-start;margin:10px 0 14px;}
        .sentenceLine{flex:1;line-height:1.6;font-weight:600;}
        .gapInput{width:220px;max-width:100%;padding:8px 10px;border:1px solid var(--border);border-radius:12px;font-size:14px;background:#fff;}
        .gapInline{display:inline-block;vertical-align:baseline;margin:0 6px;}
        .gapInline input{width:220px;max-width:100%;padding:7px 9px;border:1px solid var(--border);border-radius:10px;font-size:14px;background:#fff;}
        .mcqItem{margin:12px 0 14px;}
        .mcqPrompt{display:flex;gap:10px;align-items:flex-start;margin-bottom:10px;}
        .mcqChoices{display:flex;flex-direction:column;gap:10px;}
        .choiceRow{display:flex;gap:10px;padding:10px;border:1px solid var(--border);border-radius:14px;cursor:pointer;user-select:none;}
        .choiceRow input{margin-top:3px;}
        .optionsBox{border:1px solid var(--border);border-radius:14px;padding:10px;background:#fff;margin-top:10px;line-height:1.55;font-size:14px;}
        .optionsGrid{display:grid;grid-template-columns:1fr 1fr;gap:8px 16px;margin-top:8px;}
        .optCell b{display:inline-block;width:18px;}
        .partTabs{display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap;}
        .partTab{padding:6px 10px;border:1px solid var(--border);border-radius:999px;background:#fff;cursor:pointer;font-weight:800;font-size:13px;}
        .partTab.active{border-color:#111;background:#111;color:#fff;}
        .answer-review-panel{margin-top:18px;border:1px solid rgba(18,26,36,.08);border-radius:24px;padding:18px;background:linear-gradient(180deg, rgba(255,253,249,.98) 0%, rgba(246,239,230,.94) 100%);box-shadow:0 18px 40px rgba(18,26,36,.06);}
        .answer-review-panel.hidden{display:none;}
        .answer-review-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-bottom:16px;}
        .answer-review-head h3{margin:4px 0 0;font-size:28px;color:var(--ink);}
        .answer-review-hint{max-width:360px;color:var(--muted);font-weight:700;line-height:1.45;}
        .answer-review-list{display:grid;gap:12px;}
        .answer-review-row{border:1px solid rgba(18,26,36,.08);border-radius:18px;padding:14px;background:#fff;}
        .answer-review-row.is-correct{border-color:rgba(31,132,90,.28);box-shadow:inset 0 0 0 1px rgba(31,132,90,.08);}
        .answer-review-row.is-wrong{border-color:rgba(196,69,54,.28);box-shadow:inset 0 0 0 1px rgba(196,69,54,.08);}
        .answer-review-row-top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:10px;}
        .answer-review-badge{display:inline-flex;align-items:center;padding:5px 10px;border-radius:999px;font-size:12px;font-weight:900;letter-spacing:.04em;text-transform:uppercase;}
        .answer-review-row.is-correct .answer-review-badge{background:rgba(31,132,90,.12);color:#1f845a;}
        .answer-review-row.is-wrong .answer-review-badge{background:rgba(196,69,54,.12);color:#c44536;}
        .answer-review-student,.answer-review-correct{display:grid;gap:4px;}
        .answer-review-student span,.answer-review-correct span{font-size:12px;font-weight:800;letter-spacing:.05em;text-transform:uppercase;color:var(--muted);}
        .inline-review-note{margin-top:10px;border:1px solid rgba(18,26,36,.08);border-radius:16px;padding:12px 14px;background:#fff;display:grid;gap:8px;}
        .inline-review-note.is-correct{border-color:rgba(31,132,90,.28);box-shadow:inset 0 0 0 1px rgba(31,132,90,.08);background:rgba(31,132,90,.04);}
        .inline-review-note.is-wrong{border-color:rgba(196,69,54,.28);box-shadow:inset 0 0 0 1px rgba(196,69,54,.08);background:rgba(196,69,54,.04);}
        .inline-review-note-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;}
        .inline-review-note-title{font-weight:900;color:var(--ink);}
        .inline-review-note-badge{display:inline-flex;align-items:center;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:900;letter-spacing:.04em;text-transform:uppercase;}
        .inline-review-note.is-correct .inline-review-note-badge{background:rgba(31,132,90,.12);color:#1f845a;}
        .inline-review-note.is-wrong .inline-review-note-badge{background:rgba(196,69,54,.12);color:#c44536;}
        .inline-review-note-value{display:grid;gap:2px;}
        .inline-review-note-value span{font-size:12px;font-weight:800;letter-spacing:.05em;text-transform:uppercase;color:var(--muted);}
        .answer-review-actions{display:flex;gap:10px;justify-content:flex-end;flex-wrap:wrap;margin-top:16px;}
      `;
      document.head.appendChild(style);
    }

    function renderPanel(title, instructions) {
      const panel = document.createElement("div");
      panel.className = "panel";

      const t = document.createElement("div");
      t.className = "task-title";
      t.textContent = title;

      const inst = document.createElement("div");
      inst.className = "task-instructions";
      inst.textContent = Array.isArray(instructions) ? instructions.join("\n") : instructions || "";

      panel.appendChild(t);
      panel.appendChild(inst);
      return panel;
    }

    function saveAnswers(answers) {
      if (hasSubmittedReading) return;
      const snapshot = { ...(answers || {}) };
      if (typeof answersRef !== "undefined" && answersRef) answersRef.current = snapshot;
      S().setJSON(storageKey("answers"), snapshot);
      remainingSeconds = Math.max(0, Math.ceil((deadlineAt - Date.now()) / 1000));
      S().set(storageKey("remainingSeconds"), String(remainingSeconds));
      S().set(deadlineStorageKey, String(deadlineAt));
      if ($("autosaveStatus")) $("autosaveStatus").textContent = `Autosave: saved at ${new Date().toLocaleTimeString()}`;
    }

    function getReadingFooter() {
      return $("readingQuestions")?.querySelector(".foot") || null;
    }

    function getReviewPanel() {
      let panel = $("readingReviewPanel");
      if (panel) return panel;
      const host = $("readingQuestions");
      const footer = getReadingFooter();
      if (!host) return null;
      panel = document.createElement("div");
      panel.id = "readingReviewPanel";
      panel.className = "answer-review-panel hidden";
      if (footer && footer.parentNode === host) {
        host.insertBefore(panel, footer.nextSibling);
      } else {
        host.appendChild(panel);
      }
      return panel;
    }

    function buildQuestionNumbersFromBlock(block, out) {
      if (!block || typeof block !== "object") return;
      const push = (value) => {
        const num = Number(value);
        if (Number.isFinite(num) && num > 0) out.add(num);
      };
      (block.questions || []).forEach((item) => push(item?.q));
      (block.items || []).forEach((item) => push(item?.q));
      (block.summaryLines || []).forEach((item) => push(item?.blankQ));
    }

    function getVisibleReadingQuestionNumbers() {
      const partCfg = getActivePartConfig();
      const out = new Set();

      if (Array.isArray(partCfg?.blocks) && partCfg.blocks.length) {
        partCfg.blocks.forEach((block) => buildQuestionNumbersFromBlock(block, out));
      } else if (activePart === "part1") {
        for (let q = 1; q <= 13; q += 1) out.add(q);
      } else if (activePart === "part2") {
        for (let q = 14; q <= 26; q += 1) out.add(q);
      } else {
        for (let q = 27; q <= 40; q += 1) out.add(q);
      }

      return Array.from(out).sort((a, b) => a - b);
    }

    function getManagedAnswerKeyStorageKey() {
      const scope = String(LAUNCH_CONTEXT?.storageScope || ACTIVE_TEST_ID || TEST_ID || "reading").trim();
      const modeKey = LAUNCH_CONTEXT?.mode === "practice"
        ? `practice:${String(LAUNCH_CONTEXT?.taskType || "reading").trim()}`
        : `section:${String(LAUNCH_CONTEXT?.partId || activePart || "part1").trim()}`;
      return `${scope}:READING:managedAnswerKey:${modeKey}`;
    }

    function loadManagedAnswerOverrides() {
      return S().getJSON(getManagedAnswerKeyStorageKey(), {}) || {};
    }

    function saveManagedAnswerOverrides(map) {
      S().setJSON(getManagedAnswerKeyStorageKey(), map || {});
    }

    async function fetchReadingReview(reveal) {
      const url = R().buildAdminApiUrl?.({ action: "objectiveAnswerCheck" });
      if (!url) throw new Error("Reading review endpoint is unavailable.");

      const latest = collectCurrentAnswersFromDOM(answersRef.current);
      answersRef.current = latest;
      saveAnswers(latest);

      const token = await Auth()?.getAccessToken?.();
      const response = await fetch(url.toString(), {
        method: "POST",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          testId: ACTIVE_TEST_ID,
          skill: "reading",
          reveal: reveal === true,
          answers: latest,
          questionNumbers: getVisibleReadingQuestionNumbers(),
          overrideMap: isAdminView() ? loadManagedAnswerOverrides() : {},
        }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data || data.ok !== true) {
        throw new Error(data?.error || "Could not check reading answers.");
      }
      if (!Number(data.availableCount || 0)) {
        throw new Error("No reading answer key is configured for this section yet.");
      }
      lastReviewRows = Array.isArray(data.review) ? data.review.slice() : [];
      lastReviewRevealed = reveal === true;
      S().setJSON(reviewStorageKey("rows"), lastReviewRows);
      S().set(reviewStorageKey("revealed"), lastReviewRevealed ? "true" : "false");
      renderReviewPanel(lastReviewRows, lastReviewRevealed, Number(data.totalCorrect || 0), Number(data.totalQuestions || lastReviewRows.length || 0));
      return data;
    }

    function renderReviewPanel(rows, revealed, totalCorrect, totalQuestions) {
      const panel = getReviewPanel();
      if (!panel) return;

      const safeRows = Array.isArray(rows) ? rows : [];
      clearInlineReviewNotes();
      if (!safeRows.length) {
        panel.classList.add("hidden");
        clearNodeChildren(panel);
        return;
      }

      const correctCount = Number.isFinite(totalCorrect) ? totalCorrect : safeRows.filter((item) => item.mark).length;
      const questionCount = Number.isFinite(totalQuestions) && totalQuestions > 0 ? totalQuestions : safeRows.length;

      panel.classList.remove("hidden");
      clearNodeChildren(panel);

      const head = document.createElement("div");
      head.className = "answer-review-head";

      const headLeft = document.createElement("div");
      const topline = document.createElement("div");
      topline.className = "home-card-topline";
      topline.textContent = "Reading review";
      headLeft.appendChild(topline);

      const summary = document.createElement("h3");
      summary.textContent = `${correctCount}/${questionCount} correct`;
      headLeft.appendChild(summary);
      head.appendChild(headLeft);

      const hint = document.createElement("div");
      hint.className = "answer-review-hint";
      hint.textContent = revealed
        ? "Correct answers are shown right under each question."
        : "Correct answers stay hidden until you click See answers.";
      head.appendChild(hint);
      panel.appendChild(head);

      renderInlineReviewNotes(safeRows, revealed);

      const actions = document.createElement("div");
      actions.className = "answer-review-actions";
      const homeBtn = document.createElement("button");
      homeBtn.type = "button";
      homeBtn.className = "btn secondary";
      homeBtn.textContent = "Back to home";
      homeBtn.addEventListener("click", () => {
        try { window.IELTS?.App?.leavePracticeReviewToHome?.(); } catch (e) {}
      });
      actions.appendChild(homeBtn);
      panel.appendChild(actions);
    }

    function clearInlineReviewNotes() {
      document.querySelectorAll("#qCard .inline-review-note").forEach((node) => node.remove());
    }

    function appendInlineReviewValue(note, label, value) {
      const row = document.createElement("div");
      row.className = "inline-review-note-value";
      const labelEl = document.createElement("span");
      labelEl.textContent = label;
      row.appendChild(labelEl);
      const valueEl = document.createElement("strong");
      valueEl.textContent = value;
      row.appendChild(valueEl);
      note.appendChild(row);
    }

    function findReadingReviewHost(questionNumber) {
      const q = String(questionNumber || "").trim();
      if (!q) return null;
      let host = document.querySelector(`#qCard [data-reading-question-host="${q}"]`);
      if (host) return host;

      const controls = Array.from(document.querySelectorAll(`#qCard [data-reading-q="${q}"], #qCard input[name="q_${q}"]`));
      for (const control of controls) {
        host =
          control.closest("[data-reading-question-host]") ||
          control.closest(".qrow, .sentenceRow, .mcqItem, .choiceRow") ||
          control.parentElement;
        if (host) return host;
      }
      return null;
    }

    function renderInlineReviewNotes(rows, revealed) {
      // Notes for gaps inside a flowing summary paragraph go after the whole paragraph, in question order.
      document.querySelectorAll("#qCard [data-reading-flow]").forEach((flow) => { flow._lastReviewNote = null; });
      rows.forEach((row) => {
        const host = findReadingReviewHost(row.q);
        if (!host) return;

        const note = document.createElement("div");
        note.className = `inline-review-note ${row.mark ? "is-correct" : "is-wrong"}`;

        const head = document.createElement("div");
        head.className = "inline-review-note-head";
        const title = document.createElement("div");
        title.className = "inline-review-note-title";
        title.textContent = `Question ${String(row.q || "—")}`;
        head.appendChild(title);
        const badge = document.createElement("span");
        badge.className = "inline-review-note-badge";
        badge.textContent = row.mark ? "Correct" : "Wrong";
        head.appendChild(badge);
        note.appendChild(head);

        appendInlineReviewValue(note, "Your answer", String(row.student || "—"));
        if (revealed) appendInlineReviewValue(note, "Correct answer", String(row.correct || "—"));

        const flow = host.closest("[data-reading-flow]");
        if (flow) {
          (flow._lastReviewNote && flow._lastReviewNote.isConnected ? flow._lastReviewNote : flow.closest(".optionsBox") || flow).insertAdjacentElement("afterend", note);
          flow._lastReviewNote = note;
        } else {
          host.insertAdjacentElement("afterend", note);
        }
      });
    }

    function openManageAnswersPrompt() {
      const visible = getVisibleReadingQuestionNumbers();
      const existing = loadManagedAnswerOverrides();
      const seed = {};
      visible.forEach((q) => {
        seed[q] = existing[q] || "";
      });
      if (!Modal()?.showModal) return;
      Modal().showModal(
        "Manage reading answers",
        "Set reading answers as JSON, for example {\"1\":\"A\",\"2\":\"TRUE\",\"3\":\"ice shelves\"}.",
        {
          mode: "text",
          showCancel: true,
          submitText: "Save overrides",
          cancelText: "Cancel",
          inputLabel: "Reading override JSON",
          inputValue: JSON.stringify(seed, null, 2),
          inputPlaceholder: "{\"1\":\"A\"}",
          onConfirm(value) {
            try {
              const parsed = JSON.parse(String(value || ""));
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("bad-json");
              saveManagedAnswerOverrides(parsed);
              showNotice("Reading answer overrides saved for this browser.");
              return true;
            } catch (e) {
              Modal().setTextAreaError?.("Please paste a valid JSON object.");
              return false;
            }
          },
        }
      );
    }

    function syncReviewButtons() {
      const finishBtn = $("finishReadingReviewBtn");
      const checkBtn = $("checkReadingReviewBtn");
      const showBtn = $("showReadingAnswersBtn");
      const manageBtn = $("manageReadingAnswersBtn");
      const admin = isAdminView();
      if (finishBtn) finishBtn.disabled = hasSubmittedReading;
      if (checkBtn) {
        checkBtn.disabled = !hasSubmittedReading;
        checkBtn.classList.toggle("hidden", !REVIEW_MODE || !admin);
      }
      if (showBtn) {
        showBtn.disabled = !hasSubmittedReading || !lastReviewRows.length;
        showBtn.classList.toggle("hidden", !REVIEW_MODE || !admin);
      }
      if (manageBtn) {
        manageBtn.classList.toggle("hidden", !REVIEW_MODE || !admin);
      }
    }

    function ensureReviewButtons() {
      if (!REVIEW_MODE) return;
      const actions = document.querySelector(".reading-controls-right");
      if (!actions) return;

      const ensureBtn = (id, label, ghost) => {
        let btn = document.getElementById(id);
        if (btn) return btn;
        btn = document.createElement("button");
        btn.type = "button";
        btn.id = id;
        btn.className = ghost ? "btn secondary" : "btn";
        btn.textContent = label;
        actions.appendChild(btn);
        return btn;
      };

      const finishBtn = ensureBtn("finishReadingReviewBtn", "Finish Reading", false);
      const checkBtn = ensureBtn("checkReadingReviewBtn", "Check answers", true);
      const showBtn = ensureBtn("showReadingAnswersBtn", "See answers", true);
      const manageBtn = ensureBtn("manageReadingAnswersBtn", "Manage", true);

      if (!finishBtn.dataset.bound) {
        finishBtn.dataset.bound = "1";
        finishBtn.addEventListener("click", async () => {
          if (hasSubmittedReading) return;
          const latest = collectCurrentAnswersFromDOM(answersRef.current);
          answersRef.current = latest;
          await submitReading("Reading section finished.", latest);
          if ($("autosaveStatus")) $("autosaveStatus").textContent = "Reading finished. Check your answers below.";
          syncReviewButtons();
        });
      }

      if (!checkBtn.dataset.bound) {
        checkBtn.dataset.bound = "1";
        checkBtn.addEventListener("click", async () => {
          try {
            await fetchReadingReview(false);
            syncReviewButtons();
          } catch (error) {
            showNotice(error?.message || "Could not check reading answers.");
          }
        });
      }

      if (!showBtn.dataset.bound) {
        showBtn.dataset.bound = "1";
        showBtn.addEventListener("click", async () => {
          try {
            await fetchReadingReview(true);
            syncReviewButtons();
          } catch (error) {
            showNotice(error?.message || "Could not reveal reading answers.");
          }
        });
      }

      if (!manageBtn.dataset.bound) {
        manageBtn.dataset.bound = "1";
        manageBtn.addEventListener("click", openManageAnswersPrompt);
      }

      syncReviewButtons();
    }

    function collectCurrentAnswersFromDOM(base = {}) {
      const out = { ...(base || {}) };

      document.querySelectorAll('#qCard input[type="text"], #qCard textarea').forEach((el) => {
        const explicitQ = String(el.getAttribute("data-reading-q") || "").trim();
        const qbox = el.closest('.sentenceRow, .mcqItem, .qrow, .optionsBox')?.querySelector('.qbox');
        const q = explicitQ || qbox?.textContent?.trim();
        if (!q) return;
        out[q] = (el.value || '').trim().replace(/\s+/g, ' ');
      });

      document.querySelectorAll('#qCard select').forEach((el) => {
        const explicitQ = String(el.getAttribute("data-reading-q") || "").trim();
        const qbox = el.closest('.qrow, .optionsBox')?.querySelector('.qbox');
        const qLabel = el.closest('.optionsBox, .panel')?.querySelector('b');
        const q = explicitQ || qbox?.textContent?.trim() || qLabel?.textContent?.replace('.', '').trim();
        if (!q) return;
        out[q] = el.value || '';
      });

      document.querySelectorAll('#qCard input[type="radio"]:checked').forEach((el) => {
        const explicitQ = String(el.getAttribute("data-reading-q") || "").trim();
        if (explicitQ) {
          out[explicitQ] = el.value || '';
          return;
        }
        const name = String(el.name || '');
        const m = name.match(/^q_(\d+)$/);
        if (!m) return;
        out[m[1]] = el.value || '';
      });

      return out;
    }


    function collectPayload(answers, reason) {
      return {
        type: "reading",
        testId: TEST_ID,
        activeTestId: ACTIVE_TEST_ID,
        submittedAt: new Date().toISOString(),
        reason: String(reason || "Reading submitted."),
        answers: { ...(answers || {}) },
        activePart,
        remainingSeconds,
      };
    }

    async function submitReading(reason, answers) {
      if (hasSubmittedReading) return;

      hasSubmittedReading = true;

      if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
      }

      const latest = { ...(answers || {}) };
      answersRef.current = latest;

      S().set(storageKey("submitted"), "true");
      S().remove(deadlineStorageKey);
      S().set(storageKey("remainingSeconds"), String(remainingSeconds));
      S().setJSON(storageKey("answers"), latest);
      const payload = collectPayload(latest, reason);
      S().setJSON(storageKey("lastSubmission"), payload);

      if ($("autosaveStatus")) {
        $("autosaveStatus").textContent = "Reading submitted.";
      }

      if ($("timeLeft")) {
        $("timeLeft").textContent = UI().formatTime(remainingSeconds);
      }

      lockReadingUI();

      if (LAUNCH_CONTEXT?.mode === "section") {
        try {
          const response = await submitReadingPracticeAttempt({
            activeTestId: ACTIVE_TEST_ID,
            launchContext: LAUNCH_CONTEXT,
            payload,
          });
          const reviewRows = Array.isArray(response?.result?.reading) ? response.result.reading.slice() : [];
          lastReviewRows = reviewRows;
          lastReviewRevealed = true;
          S().setJSON(reviewStorageKey("rows"), lastReviewRows);
          S().set(reviewStorageKey("revealed"), "true");
          renderReviewPanel(
            lastReviewRows,
            true,
            Number(response?.row?.readingTotal || lastReviewRows.filter((item) => item.mark).length),
            Number(response?.row?.readingTotalQuestions || lastReviewRows.length || 0)
          );
          if ($("autosaveStatus")) {
            $("autosaveStatus").textContent = "Reading practice submitted. Review shown below.";
          }
          syncReviewButtons();
        } catch (err) {
          console.error("Reading practice submission failed:", err);
          showNotice(String(err?.message || "Could not submit Reading practice right now."), "Practice submission");
        }
      }
    }

    function transitionToWritingOnce() {
      if (LAUNCH_CONTEXT && LAUNCH_CONTEXT.mode !== "full") return;
      if (hasTransitionedToWriting) return;
      hasTransitionedToWriting = true;

      const go = () => {
        try { window.__IELTS_WRITING_INIT__ = false; } catch (e) {}
        try { window.IELTS?.Router?.setHashRoute?.(ACTIVE_TEST_ID, "writing"); } catch (e) {}
        try { window.IELTS?.Engines?.Writing?.startWritingSystem?.(); } catch (e) { console.error(e); }
      };

      const isAdmin = (UI && typeof UI().isAdminView === "function" && UI().isAdminView() === true) || (window.IELTS?.Access?.isAdmin?.() === true) || false;
      if (isAdmin) {
        go();
        return;
      }

      if (Modal && typeof Modal().showModal === "function") {
        Modal().showModal(
          "Reading submitted",
          "Reading has been submitted. Click below to start Writing.",
          {
            mode: "gate",
            submitText: "Start Writing",
            onConfirm: go,
          }
        );
        return;
      }

      go();
    }

    function loadState() {
      const answers = S().getJSON(storageKey("answers"), {}) || {};
      const savedDeadline = S().get(deadlineStorageKey, null);
      const savedRemaining = S().get(storageKey("remainingSeconds"), null);
      if (savedDeadline && !Number.isNaN(Number(savedDeadline))) {
        deadlineAt = Math.max(0, Number(savedDeadline));
        remainingSeconds = Math.max(0, Math.ceil((deadlineAt - Date.now()) / 1000));
      } else if (savedRemaining && !Number.isNaN(Number(savedRemaining))) {
        remainingSeconds = Math.max(0, Number(savedRemaining));
        deadlineAt = Date.now() + remainingSeconds * 1000;
        S().set(deadlineStorageKey, String(deadlineAt));
      } else {
        deadlineAt = Date.now() + DURATION_MINUTES * 60 * 1000;
        S().set(deadlineStorageKey, String(deadlineAt));
      }
      return { answers };
    }

    function escapeHtml(str) {
      return String(str)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#039;");
    }

    function lockReadingUI() {
      const rc = $("readingControls");
      const c = $("container");

      if (rc) rc.classList.add("view-only");
      if (c) c.classList.add("view-only");

      if (c) {
        c.querySelectorAll("input, select, textarea, button").forEach((el) => {
          el.disabled = true;
        });
      }

      if ($("submitBtn")) $("submitBtn").disabled = true;
      if ($("focusBtn")) $("focusBtn").disabled = true;
    }

    // --- render blocks (same as your code) ---
    function renderHeadingsTask(cfg, answers) {
      const panel = renderPanel(cfg.title, cfg.instructions);

      const listTitle = document.createElement("div");
      listTitle.className = "headings-list-title";
      listTitle.textContent = cfg.listTitle;
      panel.appendChild(listTitle);

      const ul = document.createElement("ol");
      ul.className = "headings-list";
      ul.style.listStyleType = "lower-roman";
      cfg.headings.forEach((h) => {
        const li = document.createElement("li");
        li.textContent = h.label;
        ul.appendChild(li);
      });
      panel.appendChild(ul);

      renderOptionalHeadingsExample(panel, cfg);

      const rows = document.createElement("div");
      rows.className = "qrows";

      cfg.questions.forEach((q) => {
        const row = document.createElement("div");
        row.className = "qrow";
        row.dataset.readingQuestionHost = String(q.q);

        const qbox = document.createElement("div");
        qbox.className = "qbox";
        qbox.textContent = String(q.q);

        const qtext = document.createElement("div");
        qtext.className = "qtext";
        qtext.textContent = q.paragraph;

        const select = document.createElement("select");
        select.className = "qselect";
        select.setAttribute("data-reading-q", String(q.q));

        const opt0 = document.createElement("option");
        opt0.value = "";
        opt0.textContent = "Select…";
        select.appendChild(opt0);

        cfg.headings.forEach((h) => {
          const opt = document.createElement("option");
          opt.value = h.value;
          opt.textContent = h.value;
          select.appendChild(opt);
        });

        select.value = answers[q.q] || "";
        select.disabled = hasSubmittedReading;

        select.addEventListener("change", () => {
          if (hasSubmittedReading) return;
          answers[q.q] = select.value;
          saveAnswers(answers);
        });

        row.appendChild(qbox);
        row.appendChild(qtext);
        row.appendChild(select);
        rows.appendChild(row);
      });

      panel.appendChild(rows);
      return panel;
    }

    function renderShortAnswerBlock(cfg, answers) {
      const panel = renderPanel(cfg.title, cfg.instructions);

      cfg.questions.forEach((item) => {
        const row = document.createElement("div");
        row.className = "sentenceRow";
        row.dataset.readingQuestionHost = String(item.q);

        const qbox = document.createElement("div");
        qbox.className = "qbox";
        qbox.textContent = String(item.q);

        const right = document.createElement("div");
        right.style.flex = "1";

        const line = document.createElement("div");
        line.className = "sentenceLine";
        line.textContent = item.text;

        const input = document.createElement("input");
        input.className = "gapInput";
        input.type = "text";
        input.placeholder = "Type your answer";
        input.setAttribute("data-reading-q", String(item.q));
        input.value = answers[item.q] ?? "";
        input.disabled = hasSubmittedReading;

        input.addEventListener("input", () => {
          if (hasSubmittedReading) return;
          const v = input.value.trim().replace(/\s+/g, " ");
          answers[item.q] = v;
          saveAnswers(answers);
        });

        right.appendChild(line);
        right.appendChild(input);

        row.appendChild(qbox);
        row.appendChild(right);
        panel.appendChild(row);
      });

      return panel;
    }

    function renderNotesBlock(cfg, answers) {
      const panel = renderPanel(cfg.title, cfg.instructions);

      const box = document.createElement("div");
      box.className = "optionsBox";

      const boxTitle = document.createElement("div");
      boxTitle.style.textAlign = "center";
      boxTitle.style.fontWeight = "900";
      boxTitle.style.marginBottom = "10px";
      boxTitle.textContent = cfg.boxTitle;

      box.appendChild(boxTitle);

      const addBullet = (htmlParts) => {
        const p = document.createElement("div");
        p.style.margin = "10px 0";
        p.style.lineHeight = "1.55";

        htmlParts.forEach((part) => {
          if (typeof part === "string") p.appendChild(document.createTextNode(part));
          else p.appendChild(part);
        });

        box.appendChild(p);
      };

      const blank = (q) => {
        const span = document.createElement("span");
        span.className = "gapInline";
        span.dataset.readingQuestionHost = String(q);
        const input = document.createElement("input");
        input.setAttribute("data-reading-q", String(q));
        input.type = "text";
        input.placeholder = "__________";
        input.value = answers[q] ?? "";
        input.disabled = hasSubmittedReading;
        input.addEventListener("input", () => {
          if (hasSubmittedReading) return;
          answers[q] = input.value.trim().replace(/\s+/g, " ");
          saveAnswers(answers);
        });
        span.appendChild(input);
        return span;
      };

      addBullet(["• Created first reflecting ", blank(9), ", subsequently made a professor at Cambridge at the age of 25."]);
      addBullet(["• Helped develop the scientific method with his experiments in ", blank(10), ", the study of light; showed that it is ", blank(11), ", not waves, that constitute light."]);
      addBullet(["• Worked out the laws of the movement of bodies in space (planets etc.), published Principia Mathematica with laws of gravity and ", blank(12), "."]);
      addBullet(["• Joint founder (with Leibniz) of ", blank(13), ", a new branch of mathematics."]);

      panel.appendChild(box);
      return panel;
    }

    function renderSentenceGapsBlock(cfg, answers) {
  const panel = renderPanel(cfg.title, cfg.instructions);

  if (cfg?.imageSrc) {
    const figure = document.createElement("figure");
    figure.style.margin = "8px 0 16px";
    figure.style.padding = "10px";
    figure.style.border = "1px solid rgba(16,24,40,.12)";
    figure.style.borderRadius = "14px";
    figure.style.background = "#fff";

    const img = document.createElement("img");
    img.src = String(cfg.imageSrc);
    img.alt = String(cfg.imageAlt || cfg.title || "Reading diagram");
    img.loading = "lazy";
    img.style.display = "block";
    img.style.width = "100%";
    img.style.maxWidth = "720px";
    img.style.height = "auto";
    img.style.margin = "0 auto";
    img.style.borderRadius = "10px";

    figure.appendChild(img);
    panel.appendChild(figure);
  }

  const bindGapInput = (input, q) => {
    input.className = "gapInput";
    input.type = "text";
    input.placeholder = "Type your answer";
    input.setAttribute("data-reading-q", String(q));
    input.value = answers[q] ?? "";
    input.disabled = hasSubmittedReading;
    input.addEventListener("input", () => {
      if (hasSubmittedReading) return;
      answers[q] = input.value;
      saveAnswers(answers);
    });
  };

  const appendInlineSegments = (host, segments, bullet = false) => {
    const line = document.createElement("div");
    line.style.lineHeight = "2";
    line.style.margin = "8px 0";
    if (bullet) {
      line.style.paddingLeft = "18px";
      line.style.textIndent = "-12px";
      line.appendChild(document.createTextNode("• "));
    }
    (segments || []).forEach((segment) => {
      if (typeof segment === "string") {
        line.appendChild(document.createTextNode(segment));
        return;
      }
      if (segment?.label) {
        const label = document.createElement("b");
        label.textContent = segment.label;
        line.appendChild(label);
        if (segment.text) line.appendChild(document.createTextNode(segment.text));
        return;
      }
      if (segment?.q != null) {
        const qnum = document.createElement("span");
        qnum.className = "qbox";
        qnum.style.display = "inline-flex";
        qnum.style.margin = "0 6px";
        qnum.style.verticalAlign = "middle";
        qnum.textContent = String(segment.q);
        line.appendChild(qnum);

        const inlineGap = document.createElement("span");
        inlineGap.className = "gapInline";
        const input = document.createElement("input");
        bindGapInput(input, segment.q);
        inlineGap.appendChild(input);
        line.appendChild(inlineGap);
      }
    });
    host.appendChild(line);
  };

  if ((cfg.inlineSections || []).length) {
    const box = document.createElement("div");
    box.className = "optionsBox";
    (cfg.inlineSections || []).forEach((section) => {
      if (section.heading) {
        const heading = document.createElement("div");
        heading.style.fontWeight = "900";
        heading.style.margin = "10px 0";
        heading.textContent = section.heading;
        box.appendChild(heading);
      }
      (section.lines || []).forEach((lineCfg) => {
        appendInlineSegments(box, lineCfg.segments || [], Boolean(lineCfg.bullet));
      });
    });
    panel.appendChild(box);
    return panel;
  }

  if (cfg.contextTitle || (cfg.contextLines || []).length) {
    const box = document.createElement("div");
    box.className = "optionsBox";

    if (cfg.contextTitle) {
      const title = document.createElement("div");
      title.style.fontWeight = "900";
      title.style.marginBottom = "10px";
      title.textContent = cfg.contextTitle;
      box.appendChild(title);
    }

    (cfg.contextLines || []).forEach((lineCfg) => {
      const line = document.createElement("div");
      line.style.lineHeight = "1.7";
      line.style.margin = "8px 0";

      if (lineCfg?.label) {
        const label = document.createElement("b");
        label.textContent = lineCfg.label;
        line.appendChild(label);
        if (lineCfg.text) line.appendChild(document.createTextNode(` ${lineCfg.text}`));
      } else {
        line.textContent = String(lineCfg?.text || "");
      }

      box.appendChild(line);
    });

    panel.appendChild(box);
  }

  // Summary completion reads as one flowing paragraph with the gaps inline, like the printed paper.
  // (Notes, sentence completion, forms and tables stay as separate lines.) block.display = "list" opts out.
  const instructionText = [].concat(Array.isArray(cfg.instructions) ? cfg.instructions : []).join(" ");
  const flowAsParagraph =
    cfg.display === "paragraph" ||
    (cfg.display !== "list" && /\bsummary\b/i.test(instructionText) && (cfg.items || []).length > 1);
  if (flowAsParagraph) {
    const box = document.createElement("div");
    box.className = "optionsBox";
    const para = document.createElement("div");
    para.setAttribute("data-reading-flow", "1");
    para.style.lineHeight = "2.3";
    (cfg.items || []).forEach((item) => {
      const attached = Boolean(item.inlineWithPrevious || item.leadingBlank);
      const before = attached ? "" : String(item.text || "").trim();
      const after = String((attached ? item.text2 : item.tail) || "").trim();
      if (before) para.appendChild(document.createTextNode(before + " "));

      const host = document.createElement("span");
      host.dataset.readingQuestionHost = String(item.q);
      const qnum = document.createElement("span");
      qnum.className = "qbox";
      qnum.style.display = "inline-flex";
      qnum.style.width = "28px";
      qnum.style.height = "28px";
      qnum.style.margin = "0 4px 0 2px";
      qnum.style.verticalAlign = "middle";
      qnum.textContent = String(item.q);
      host.appendChild(qnum);
      const inlineGap = document.createElement("span");
      inlineGap.className = "gapInline";
      inlineGap.style.margin = "0 2px";
      const input = document.createElement("input");
      bindGapInput(input, item.q);
      input.style.width = "150px";
      inlineGap.appendChild(input);
      host.appendChild(inlineGap);
      para.appendChild(host);
      para.appendChild(document.createTextNode(after ? ` ${after} ` : " "));
    });
    box.appendChild(para);
    panel.appendChild(box);
    return panel;
  }

  (cfg.items || []).forEach((item) => {
    const row = document.createElement("div");
    row.className = "sentenceRow";
    row.dataset.readingQuestionHost = String(item.q);

    const qbox = document.createElement("div");
    qbox.className = "qbox";
    qbox.textContent = String(item.q);

    const right = document.createElement("div");
    right.style.flex = "1";

    const line = document.createElement("div");
    line.className = "sentenceLine";

    const input = document.createElement("input");
    bindGapInput(input, item.q);

    // CASE 1: this gap must be attached to the previous sentence line
    if (item.inlineWithPrevious) {
      const prevRow = panel.lastElementChild;
      const prevLine = prevRow?.querySelector(".sentenceLine");

      if (prevLine) {
        const qnum = document.createElement("span");
qnum.className = "qbox";
qnum.style.display = "inline-flex";
qnum.style.margin = "0 6px 0 10px";
qnum.style.verticalAlign = "middle";
qnum.textContent = `${item.q}`;

        const inlineGap = document.createElement("span");
        inlineGap.className = "gapInline";
        inlineGap.appendChild(input);

        prevLine.appendChild(document.createTextNode(" "));
        prevLine.appendChild(qnum);
        prevLine.appendChild(inlineGap);
        prevLine.appendChild(document.createTextNode(item.text2 || ""));
        return;
      }
    }

    // CASE 2: sentence starts with a blank
    if (item.leadingBlank) {
      const inlineGap = document.createElement("span");
      inlineGap.className = "gapInline";
      inlineGap.appendChild(input);

      line.appendChild(inlineGap);
      line.appendChild(document.createTextNode(" " + (item.text2 || "")));

      right.appendChild(line);
      row.appendChild(qbox);
      row.appendChild(right);
      panel.appendChild(row);
      return;
    }

    // CASE 3: normal sentence gap -> ALWAYS inline inside sentence
    line.appendChild(document.createTextNode((item.text || "") + " "));

    const inlineGap = document.createElement("span");
    inlineGap.className = "gapInline";
    inlineGap.appendChild(input);
    line.appendChild(inlineGap);

    if (item.tail) {
      line.appendChild(document.createTextNode(item.tail));
    }

    right.appendChild(line);
    row.appendChild(qbox);
    row.appendChild(right);
    panel.appendChild(row);
  });

  return panel;
}

    function resolveTFNGChoices(cfg) {
      const instructionText = []
        .concat(Array.isArray(cfg?.instructions) ? cfg.instructions : [])
        .map((value) => String(value || "").toLowerCase())
        .join(" ");

      const writerMode =
        /\b(views?|claims?)\s+of\s+the\s+writer\b/.test(instructionText) ||
        /\bwhat\s+the\s+writer\s+thinks\b/.test(instructionText) ||
        /\byes\s+if\s+the\s+statement\s+agrees\b/.test(instructionText);

      const provided = Array.isArray(cfg?.customChoices) ? cfg.customChoices.map((value) => String(value || "").trim().toUpperCase()) : null;
      if (provided && provided.length) {
        if (writerMode) {
          return provided.map((choice) => {
            if (choice === "TRUE") return "YES";
            if (choice === "FALSE") return "NO";
            return choice;
          });
        }
        return provided;
      }

      return writerMode ? ["YES", "NO", "NOT GIVEN"] : ["TRUE", "FALSE", "NOT GIVEN"];
    }

    function renderTFNGBlock(cfg, answers) {
      const panel = renderPanel(cfg.title, cfg.instructions);
      const choices = resolveTFNGChoices(cfg);

      cfg.items.forEach((item) => {
        const block = document.createElement("div");
        block.className = "mcqItem";
        block.dataset.readingQuestionHost = String(item.q);

        const prompt = document.createElement("div");
        prompt.className = "mcqPrompt";

        const qbox = document.createElement("div");
        qbox.className = "qbox";
        qbox.textContent = String(item.q);

        const text = document.createElement("div");
        text.className = "qtext";
        text.textContent = item.text;

        prompt.appendChild(qbox);
        prompt.appendChild(text);

        const choicesWrap = document.createElement("div");
        choicesWrap.className = "mcqChoices";

        const selected = answers[item.q] ?? "";

        choices.forEach((c) => {
          const label = document.createElement("label");
          label.className = "choiceRow";

          const input = document.createElement("input");
          input.type = "radio";
          input.name = `q_${item.q}`;
          input.setAttribute("data-reading-q", String(item.q));
          input.value = c;
          input.checked = selected === c;
          input.disabled = hasSubmittedReading;

          input.addEventListener("change", () => {
            if (hasSubmittedReading) return;
            answers[item.q] = c;
            saveAnswers(answers);
          });

          const t = document.createElement("div");
          t.textContent = c;

          label.appendChild(input);
          label.appendChild(t);
          choicesWrap.appendChild(label);
        });

        block.appendChild(prompt);
        block.appendChild(choicesWrap);
        panel.appendChild(block);
      });

      return panel;
    }

    function renderMCQBlock(cfg, answers) {
      const panel = renderPanel(cfg.title, cfg.instructions);

      cfg.items.forEach((item) => {
        const block = document.createElement("div");
        block.className = "mcqItem";
        block.dataset.readingQuestionHost = String(item.q);

        const prompt = document.createElement("div");
        prompt.className = "mcqPrompt";

        const qbox = document.createElement("div");
        qbox.className = "qbox";
        qbox.textContent = String(item.q);

        const text = document.createElement("div");
        text.className = "qtext";
        text.textContent = `${item.q}. ${item.text}`;

        prompt.appendChild(qbox);
        prompt.appendChild(text);

        const choicesWrap = document.createElement("div");
        choicesWrap.className = "mcqChoices";

        const selected = answers[item.q] ?? "";

        Object.entries(item.choices).forEach(([letter, choiceText]) => {
          const label = document.createElement("label");
          label.className = "choiceRow";

          const input = document.createElement("input");
          input.type = "radio";
          input.name = `q_${item.q}`;
          input.setAttribute("data-reading-q", String(item.q));
          input.value = letter;
          input.checked = selected === letter;
          input.disabled = hasSubmittedReading;

          input.addEventListener("change", () => {
            if (hasSubmittedReading) return;
            answers[item.q] = letter;
            saveAnswers(answers);
          });

          const t = document.createElement("div");
          t.innerHTML = `<b style="display:inline-block;width:18px">${letter}</b> ${escapeHtml(choiceText)}`;

          label.appendChild(input);
          label.appendChild(t);
          choicesWrap.appendChild(label);
        });

        block.appendChild(prompt);
        block.appendChild(choicesWrap);
        panel.appendChild(block);
      });

      return panel;
    }

    function renderEndingsMatchBlock(cfg, answers) {
      const panel = renderPanel(cfg.title, cfg.instructions);

      const rows = document.createElement("div");
      rows.className = "qrows";

      cfg.items.forEach((item) => {
        const row = document.createElement("div");
        row.className = "qrow";
        row.dataset.readingQuestionHost = String(item.q);

        const qbox = document.createElement("div");
        qbox.className = "qbox";
        qbox.textContent = String(item.q);

        const qtext = document.createElement("div");
        qtext.className = "qtext";
        qtext.textContent = item.text;

        const select = document.createElement("select");
        select.className = "qselect";
        select.setAttribute("data-reading-q", String(item.q));

        const opt0 = document.createElement("option");
        opt0.value = "";
        opt0.textContent = "Select…";
        select.appendChild(opt0);

        Object.keys(cfg.endings).forEach((letter) => {
          const opt = document.createElement("option");
          opt.value = letter;
          opt.textContent = letter;
          select.appendChild(opt);
        });

        select.value = answers[item.q] || "";
        select.disabled = hasSubmittedReading;

        select.addEventListener("change", () => {
          if (hasSubmittedReading) return;
          answers[item.q] = select.value;
          saveAnswers(answers);
        });

        row.appendChild(qbox);
        row.appendChild(qtext);
        row.appendChild(select);
        rows.appendChild(row);
      });

      panel.appendChild(rows);

      if (cfg.hideOptionsList === true) {
        return panel;
      }

      const box = document.createElement("div");
      box.className = "optionsBox";
      const grid = document.createElement("div");
      grid.className = "optionsGrid";

      Object.entries(cfg.endings).forEach(([letter, txt]) => {
        const cell = document.createElement("div");
        cell.className = "optCell";
        cell.innerHTML = `<b>${letter}.</b> ${escapeHtml(txt)}`;
        grid.appendChild(cell);
      });

      box.appendChild(grid);
      panel.appendChild(box);
      return panel;
    }

    function renderSummarySelectBlock(cfg, answers) {
      const panel = renderPanel(cfg.title, cfg.instructions);

      const st = document.createElement("div");
      st.style.fontWeight = "900";
      st.style.textAlign = "center";
      st.style.marginBottom = "10px";
      st.textContent = cfg.summaryTitle;
      panel.appendChild(st);

      const summaryBox = document.createElement("div");
      summaryBox.className = "optionsBox";

      // Render all summary lines as one continuous flowing paragraph
      const summaryPara = document.createElement("div");
      summaryPara.style.lineHeight = "2.2";

      const makeSelect = (blankQ) => {
        const select = document.createElement("select");
        select.className = "qselect";
        select.setAttribute("data-reading-q", String(blankQ));
        select.style.display = "inline-block";
        select.style.width = "60px";
        select.style.verticalAlign = "middle";
        select.style.margin = "0 5px";
        const opt0 = document.createElement("option");
        opt0.value = "";
        opt0.textContent = "—";
        select.appendChild(opt0);
        cfg.options.forEach((o) => {
          const opt = document.createElement("option");
          opt.value = o.letter;
          opt.textContent = o.letter;
          select.appendChild(opt);
        });
        select.value = answers[blankQ] || "";
        select.disabled = hasSubmittedReading;
        select.addEventListener("change", () => {
          if (hasSubmittedReading) return;
          answers[blankQ] = select.value;
          saveAnswers(answers);
        });
        return select;
      };

      cfg.summaryLines.forEach((line) => {
        const host = document.createElement("span");
        host.dataset.readingQuestionHost = String(line.blankQ);

        const qLabel = document.createElement("b");
        qLabel.textContent = `${line.blankQ}. `;
        host.appendChild(qLabel);

        const textBefore = line.text || line.before || "";
        if (textBefore) host.appendChild(document.createTextNode(textBefore + " "));
        host.appendChild(makeSelect(line.blankQ));
        const textAfter = line.tail || line.after || "";
        if (textAfter) host.appendChild(document.createTextNode(" " + textAfter));

        summaryPara.appendChild(host);
        summaryPara.appendChild(document.createTextNode(" "));
      });

      summaryBox.appendChild(summaryPara);

      panel.appendChild(summaryBox);

      const optionsBox = document.createElement("div");
      optionsBox.className = "optionsBox";
      optionsBox.style.marginTop = "12px";

      const ot = document.createElement("div");
      ot.style.fontWeight = "900";
      ot.textContent = cfg.optionsTitle;
      optionsBox.appendChild(ot);

      const grid = document.createElement("div");
      grid.className = "optionsGrid";
      cfg.options.forEach((o) => {
        const cell = document.createElement("div");
        cell.className = "optCell";
        cell.innerHTML = `<b>${o.letter}</b> ${escapeHtml(o.word)}`;
        grid.appendChild(cell);
      });
      optionsBox.appendChild(grid);

      panel.appendChild(optionsBox);
      return panel;
    }

    function buildPartTabs() {
      const controls = $("readingControls") || document.querySelector(".controls");
      if (!controls) return;
      const existing = controls.querySelector(".partTabs");
      if (existing) existing.remove();

      const tabs = document.createElement("div");
      tabs.className = "partTabs";

      const makeBtn = (id, label) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "partTab";
        b.dataset.part = id;
        b.textContent = label;
        b.addEventListener("click", () => switchPart(id));
        return b;
      };

      getAvailablePartDescriptors().forEach((part) => {
        tabs.appendChild(makeBtn(part.id, part.label));
      });

      controls.appendChild(tabs);
      refreshTabUI();
    }

    function refreshTabUI() {
      const tabs = document.querySelectorAll(".partTab");
      tabs.forEach((btn) => {
        const id = String(btn.dataset.part || "");
        btn.classList.toggle("active", id === activePart);
      });
    }

    function syncReadingHighlights() {
      try {
        const HL = window.IELTS?.Highlighting;
        const passageEl = $("passage");
        const qCard = $("qCard");
        if (HL?.registerReadingRoots) HL.registerReadingRoots(activePart, passageEl, qCard);
      } catch (e) {}
    }

    function switchPart(partId) {
      const allowed = new Set(getAvailablePartDescriptors().map((part) => part.id));
      if (!allowed.has(partId)) return;
      if (partId === activePart) return;

      try { window.IELTS?.Highlighting?.saveReadingPartHighlights?.(activePart); } catch (e) {}

      if (!hasSubmittedReading) {
        const latest = collectCurrentAnswersFromDOM(answersRef.current);
        saveAnswers(latest);
      }

      activePart = partId;
      try { window.IELTS = window.IELTS || {}; window.IELTS.__ACTIVE_READING_PART = activePart; } catch (e) {}
      refreshTabUI();

      renderPassageForActivePart();

      const fresh = loadState().answers;
      answersRef.current = fresh;
      renderQuestionsForActivePart(fresh);

      syncReadingHighlights();
      try { window.IELTS?.Highlighting?.restoreReadingPartHighlights?.(activePart); } catch (e) {}

      if (hasSubmittedReading) {
        lockReadingUI();
        if (REVIEW_MODE && lastReviewRows.length) {
          renderReviewPanel(lastReviewRows, lastReviewRevealed);
          syncReviewButtons();
        }
        // If the page is refreshed after Reading was submitted, show the Writing gate.
        transitionToWritingOnce();
      }
    }

    function renderPassageForActivePart() {
      const passageEl = $("passage");
      if (!passageEl) return;

      const partCfg = getActivePartConfig();
      const text = String(partCfg?.passageText || "").trim();
      clearNodeChildren(passageEl);

      text
        .split("\n\n")
        .map((para) => para.trim())
        .filter(Boolean)
        .forEach((para, index) => {
          const node = document.createElement(index === 0 ? "h2" : "p");
          const lines = para.split("\n");
          lines.forEach((line, lineIndex) => {
            if (lineIndex) node.appendChild(document.createElement("br"));
            node.appendChild(document.createTextNode(line));
          });
          passageEl.appendChild(node);
        });
    }
    function renderQuestionsForActivePart(answers) {
      const card = $("qCard");
      if (!card) return;
      card.innerHTML = "";

      const partCfg = getActivePartConfig();
      if (partCfg && typeof partCfg.renderQuestions === "function") {
        card.appendChild(partCfg.renderQuestions(answers));
        return;
      }

      const blocks = Array.isArray(partCfg?.blocks) ? partCfg.blocks : [];
      blocks.forEach((block) => {
        card.appendChild(renderDynamicBlock(block, answers));
      });
    }

    function startTimer(answersRef) {
      remainingSeconds = Math.max(0, Math.ceil((deadlineAt - Date.now()) / 1000));
      if ($("timeLeft")) $("timeLeft").textContent = UI().formatTime(remainingSeconds);

      if (hasSubmittedReading) {
        if ($("autosaveStatus")) $("autosaveStatus").textContent = "Reading submitted (locked).";
        lockReadingUI();
        if (REVIEW_MODE && lastReviewRows.length) {
          renderReviewPanel(lastReviewRows, lastReviewRevealed);
          syncReviewButtons();
        }
        // Ensure user can proceed to Writing even after a refresh.
        transitionToWritingOnce();
        return;
      }

      if (remainingSeconds === 0) {
        answersRef.current = collectCurrentAnswersFromDOM(loadState().answers);
        saveAnswers(answersRef.current);
        if (!hasSubmittedReading) submitReading("Reading time ended. Auto-submitted.", answersRef.current);
        transitionToWritingOnce();
        return;
      }

      timerInterval = setInterval(() => {
        remainingSeconds = Math.max(0, Math.ceil((deadlineAt - Date.now()) / 1000));

        if ($("timeLeft")) $("timeLeft").textContent = UI().formatTime(remainingSeconds);

        if (!hasSubmittedReading && remainingSeconds % 5 === 0) {
          saveAnswers(answersRef.current);
        }

        if (remainingSeconds === 0) {
          clearInterval(timerInterval);
          timerInterval = null;

          answersRef.current = collectCurrentAnswersFromDOM(loadState().answers);
          saveAnswers(answersRef.current);

          if (!hasSubmittedReading) submitReading("Reading time ended. Auto-submitted.", answersRef.current);
          transitionToWritingOnce();
        }
      }, 1000);
    }

    // INIT
    injectStyles();
    const availableParts = getAvailablePartDescriptors();
    if (!availableParts.some((part) => part.id === activePart)) {
      activePart = availableParts[0]?.id || "part1";
    }
    const answersRef = { current: loadState().answers };

    buildPartTabs();
    initReadingSplitter();
    ensureReviewButtons();
    try { window.IELTS = window.IELTS || {}; window.IELTS.__ACTIVE_READING_PART = activePart; } catch (e) {}
    renderPassageForActivePart();
    renderQuestionsForActivePart(answersRef.current);
    syncReadingHighlights();
    try { window.IELTS?.Highlighting?.restoreReadingPartHighlights?.(activePart); } catch (e) {}

    if (hasSubmittedReading) {
      lockReadingUI();
      if (REVIEW_MODE && lastReviewRows.length) {
        renderReviewPanel(lastReviewRows, lastReviewRevealed);
        syncReviewButtons();
      }
      // If the page is refreshed after Reading was submitted, show the Writing gate.
      transitionToWritingOnce();
    }

    if ($("submitBtn")) {
      $("submitBtn").addEventListener("click", async () => {
        if (REVIEW_MODE) return;
        // Admin-only: students should NOT see/use the submit button
        if (!isAdminView()) return;
        if (hasSubmittedReading) return;
        Modal().showModal("Submit Reading now?", "Students will be asked to start Writing.", {
          mode: "confirm",
          submitText: "Submit now",
          onConfirm: async () => {
            const latest = collectCurrentAnswersFromDOM(answersRef.current);
            answersRef.current = latest;
            await submitReading("Student submitted reading early.", latest);

            if (timerInterval) {
              clearInterval(timerInterval);
              timerInterval = null;
            }

            transitionToWritingOnce();
          },
        });
      });
    }

    syncReviewButtons();

    startTimer(answersRef);
  }

  window.IELTS = window.IELTS || {};
  window.IELTS.Engines = window.IELTS.Engines || {};
  window.IELTS.Engines.Reading = { startReadingSystem };
})();
