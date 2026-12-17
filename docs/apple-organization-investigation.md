# Apple-native tab organization investigation

Checked 2026-11-11. Scope: official Apple documentation, public SDK declarations, and a temporary availability-only Swift probe. AI1's experiment and production code were left alone.

## Result

Apple confirms that Safari uses Apple Intelligence to organize tabs into topics. The sources checked do **not** establish whether that feature's analysis, grouping, or naming runs on-device, in Private Cloud Compute (PCC), or across both. Public on-device APIs can support an independent implementation; their existence does not identify Safari's implementation.

The useful local result: both the default Foundation Models model and its content-tagging use case report `available`. English contextual-embedding assets report present. English sentence-embedding revision 1 is supported, but its asset readiness was not established: checking that by constructing a sentence embedding would exceed this investigation's no-model-loading boundary.

## What Apple actually says about Safari

The [WWDC26 keynote][1], in Beth's Safari segment, says:

> “Safari analyzes each page, identifies similarities, and then brings related tabs together”

It also says Safari adds related new tabs as browsing continues, and lets people close a topic or save it as a Tab Group. This establishes the announced behavior, not the input representation, model, clustering algorithm, or execution location.

Apple's [June 8, 2026 announcement][2] says:

> “Safari can now simplify multi-tab browsing by automatically organizing a user’s tabs into relevant topics.”

The same section says Safari's intelligence works “without exposing personal browsing data to anyone, including Apple.” That privacy promise is **not evidence of exclusively local execution**. Elsewhere in the same announcement Apple says its models run on-device and on servers using PCC, and that PCC does not make personal data accessible to Apple.

Two search-result traps mattered here. A generated search summary called Safari grouping “on-device,” but the cited keynote passage does not. The [Safari product page][3] does explicitly say “on-device intelligence,” but in the **Intelligent Tracking Prevention** section, not about topic grouping. Neither supports transferring that claim to tab organization. The announcement's readable-page extraction also omitted its Safari prose; the quotes above were checked against the original HTML text.

**Unresolved:** even the weaker claim that Safari topic grouping uses some on-device ML component is not established by these feature-specific passages. That is plausible given Apple's architecture, but remains inference. No Safari executable, private framework, process, browsing data, history, tabs, or settings were inspected.

## Public native alternatives

| API | Established capability | Relevance and limit |
| --- | --- | --- |
| `NLEmbedding.sentenceEmbedding(for:)` | Maps sentences to vectors; `vector(for:)` and cosine distance support semantic comparison. Available since macOS 11. [4] | Smallest native candidate for similarity-based grouping. Application code must still cluster, handle outliers, and name groups. No quality or latency result from this investigation. |
| `NLContextualEmbedding` | Produces contextual **subword-token** vectors. Available since macOS 14. Apple recommends considering `NLEmbedding` for semantic similarity. [5] | Not a drop-in sentence embedding. Pooling produces a vector but does not establish its suitability for similarity clustering. Better justified for a trained classification/tagging pipeline than as an assumed upgrade. |
| `SystemLanguageModel(useCase: .contentTagging)` | Adapted **on-device** language model for topic, action, object, and emotion tags. Supports `@Generable` output. Available in the macOS 26 SDK API family. [6][7] | Strong native candidate for per-item topic labels. Tags are not a complete partition of tabs, stable cluster IDs, or a guarantee of consistent granularity. |
| `SystemLanguageModel.default` with `@Generable` | General on-device text generation with structured output. [6][8] | Candidate for a group plan or group names when rules exceed simple tagging. A valid structure does not guarantee correct membership, coverage, or nonoverlap; those still need validation. |

Apple's content-tagging guide says the model produces tags of one to a few lowercase words. It is not a normal question-answering model: asking it a question produces tags *about* that question. Apple recommends topic/emotion tagging for very short inputs and the general model for more complex tagging constraints. It also warns that reusing a session can produce tags influenced by earlier turns. A future per-item evaluation should isolate sessions rather than accidentally introducing cross-item history. [7]

These are public capabilities, not a public Safari grouping API identified by this investigation. The local SDK also declares `PrivateCloudComputeLanguageModel` (macOS 27+), so “uses FoundationModels” alone no longer identifies an on-device backend. That separate cloud type was not instantiated or queried; an on-device experiment should explicitly select `SystemLanguageModel`.

## Local environment and runtime observations

This session's environment differs from the reported parent CLT environment. No developer-path settings were changed.

| Item | Observed |
| --- | --- |
| OS | macOS 27.0.1, build `26A434` |
| Active developer directory | `/Applications/Xcode.app/Contents/Developer` |
| Xcode | 27.2, build `27B52` |
| SDK | macOS 27.2 |
| Compiler | Apple Swift 6.4.2, `swiftlang-6.4.2.1.9`, clang `2100.4.1.1` |
| Compiler default target | `arm64-apple-macosx27.0.0` |
| Probe deployment target | `arm64-apple-macos27.0` |

Public SDK root:

```text
/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX27.2.sdk
```

Declarations checked beneath that root:

- `System/Library/Frameworks/NaturalLanguage.framework/Headers/NLEmbedding.h`
- `System/Library/Frameworks/NaturalLanguage.framework/Headers/NLContextualEmbedding.h`
- `System/Library/Frameworks/FoundationModels.framework/Modules/FoundationModels.swiftmodule/arm64e-apple-macos.swiftinterface`

The FoundationModels interface declares module version `2.1.14`, emitted by Swift `6.4.2.1.4` for SDK target `arm64e-apple-macos27.2`. Those are **SDK declaration facts**, not an inventory of the running framework. The temporary probe compiled and ran successfully with the selected compiler against the installed OS.

Observed output:

```text
SystemLanguageModel.default.availability=available
SystemLanguageModel.contentTagging.availability=available
NLEmbedding.english.supportedWordRevisions=[1]
NLEmbedding.english.currentWordRevision=1
NLEmbedding.english.supportedSentenceRevisions=[1]
NLEmbedding.english.currentSentenceRevision=1
NLContextualEmbedding.english.modelIdentifier=5C45D94E-BAB4-4927-94B6-8B5745C46289
NLContextualEmbedding.english.revision=1
NLContextualEmbedding.english.hasAvailableAssets=true
```

Interpretation:

- Foundation Models readiness is an actual runtime response, not an inference from SDK presence. It is a point-in-time status, not a successful generation test or a guarantee of future availability.
- Supported `NLEmbedding` revisions identify supported versions, not a verified model load or asset inventory. [9]
- `NLContextualEmbedding.hasAvailableAssets` explicitly reports on-device asset availability. Its header says construction does not load the model until needed; loading and requesting assets are separate methods. No such methods were called.
- Only English was queried. No asset directories or model files were scanned. Hardware model/RAM were not rechecked; the previously reported M2 Pro/32 GB is not a new finding here.

### Probe and reproducibility

Temporary source and executable remain at `/tmp/apple-organization-availability.akmcEd/`, with a compiler module cache confined to that directory. The source contains only these queries:

```swift
import FoundationModels
import NaturalLanguage

print("SystemLanguageModel.default.availability=\(SystemLanguageModel.default.availability)")
print("SystemLanguageModel.contentTagging.availability=\(SystemLanguageModel(useCase: .contentTagging).availability)")
print("NLEmbedding.english.supportedWordRevisions=\(Array(NLEmbedding.supportedRevisions(for: .english)))")
print("NLEmbedding.english.currentWordRevision=\(NLEmbedding.currentRevision(for: .english))")
print("NLEmbedding.english.supportedSentenceRevisions=\(Array(NLEmbedding.supportedSentenceEmbeddingRevisions(for: .english)))")
print("NLEmbedding.english.currentSentenceRevision=\(NLEmbedding.currentSentenceEmbeddingRevision(for: .english))")
if let embedding = NLContextualEmbedding(language: .english) {
    print("NLContextualEmbedding.english.modelIdentifier=\(embedding.modelIdentifier)")
    print("NLContextualEmbedding.english.revision=\(embedding.revision)")
    print("NLContextualEmbedding.english.hasAvailableAssets=\(embedding.hasAvailableAssets)")
} else {
    print("NLContextualEmbedding.english=nil")
}
```

Build used explicit `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`, `xcrun --sdk macosx swiftc`, an explicit SDK path, `-target arm64-apple-macos27.0`, and a temporary `-module-cache-path`.

No `LanguageModelSession`, `respond`, `prewarm`, embedding factory that loads a sentence/word model, `load`, `embeddingResult`, `vector`, or `requestAssets` call was made. No inference or model download was requested. Framework-internal side effects were not instrumented; this is an API-level availability check, not a measured zero-I/O guarantee. Public documentation was retrieved over the network. No shipped executable was reverse-engineered; REA skill guidance was read, but binary analysis was unnecessary for the scoped public-interface findings.

## Next possible experiment — not run

With separate approval for model loading and inference, compare **English `NLEmbedding` sentence vectors** against **Foundation Models content tags** on the same small, synthetic title/description set. Freeze the input text and expected group relationships first; exclude browser data. Measure grouping precision/coverage, over-merging, outliers, label usefulness, latency, and repeatability. Keep content-tagging sessions independent and validate all returned IDs if testing a structured group plan.

Start with those two public APIs rather than token pooling, private Safari frameworks, or a production integration. If sentence embeddings cannot load from existing assets, stop and report it rather than downloading anything. Even a strong result would demonstrate an independent Apple-native alternative, not reproduce or identify Safari's algorithm.

## Sources

Official pages checked directly, with Context7 used for API discovery. Apple documentation JSON under `/tutorials/data/documentation/` supplied readable content when the HTML pages required JavaScript.

[1]: https://developer.apple.com/videos/play/wwdc2026/101/
[2]: https://www.apple.com/newsroom/2026/06/apple-intelligence-brings-powerful-ai-capabilities-into-everyday-experiences/
[3]: https://www.apple.com/safari/
[4]: https://developer.apple.com/documentation/naturallanguage/finding-similarities-between-pieces-of-text
[5]: https://developer.apple.com/documentation/naturallanguage/nlcontextualembedding
[6]: https://developer.apple.com/documentation/foundationmodels/systemlanguagemodel
[7]: https://developer.apple.com/documentation/foundationmodels/categorizing-and-organizing-data-with-content-tags
[8]: https://developer.apple.com/documentation/foundationmodels/generable
[9]: https://developer.apple.com/documentation/naturallanguage/nlembedding/supportedsentenceembeddingrevisions(for:)
