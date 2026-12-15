# 原器の候補

- 作成日：2026-12-08。調べたのは 2026-12-07（UTC）である。
- 方法：1〜8章は、モデルカード、ライセンス文、論文、MTEB の結果、Hugging Face API だけを読んで書いた。第一候補の重みは 2026-12-08 に落とし、9章で測った。
- 対象：SPEC 6.2 の原器（`situation` をベクトルにする公開の埋め込みモデル）。条件は SPEC 13章の2である。
- 数値と許諾の記述には出典を付けた（3.2）。確かめていないことには「未確認」と書いた。

## 1. 結論

- **決定（2026-12-15）**：持ち主の言葉「原器はEmbeddingGemma 2の案を採用して使ってよい。固定は記憶がたまって別の機械でも測ってから」。EG2 を 9.9 の版の案で採用する（案）。**凍結はまだしない。** 凍結の条件は、実際の記憶が数百件たまり、別の機械でも同じ値が出ることを測ってからである（10章）。
- **第一候補**：`google/embeddinggemma-2`（以下 EG2）の文章部。`onnx-community/embeddinggemma-2-ONNX` の fp32 版を、Node 24 から onnxruntime-node で動かす。接頭辞は `task: sentence similarity | query: ` か `task: clustering | query: ` のどちらかを、落とした後の試験（7章）で選び、原器の版の一部として固定する。
- **予備**：`Alibaba-NLP/gte-multilingual-base`（以下 GTE）。
- 落とす物は6章に、落とした後に確かめることは7章に、残る危うさは8章に書いた。
- **落とした後の測定（2026-12-08、9章）**：原器として使える。条件が3つ付く（追加トークンを外したトークナイザ、1状況ずつの計算、記号の値を戻した入力）。接頭辞は、上の2案より、記録に `title: none | text: `、問いに `task: search result | query: ` を付ける検索用の組が少し良かった。版の案は 9.9 にある。

## 2. 基準

| # | 基準 | 見たこと |
|---|---|---|
| 1 | 許諾 | 重みが公開され、再配布と商用利用ができるか。独自の条項（Gemma 利用規約など）には印を付けた。非商用は外した |
| 2 | 質 | 短い英語の状況文どうしの近さ（STS）とまとまり（クラスタリング）を重く見た。検索の点は参考にとどめた。日本語の問いが英語の状況文に届くかは、JSICK と Tatoeba（日英）で見た |
| 3 | VPS | GPU なし、4 vCPU、空きメモリ約 2.7 GB を他のサービスと分け合う。fp32 の重みで 1.3 GB 程度までを目安にした。推論中の作業領域と、他のサービスの分を残すためである |
| 4 | 住所の性質 | 次元、MRL（先頭の次元だけで使えるか）、最大長、接頭辞の要否。状況は200字の文が4つまで（SPEC 13章の8）なので、800字、英語でおよそ200トークンが入ればよい |
| 5 | 再現性と寿命 | 版を固定できるか。CPU の fp32 で同じ値が出るか。重みを自前で保管し、配ってよいか。保守元と公開日 |
| 6 | 実行系 | Node 24 から動くか（transformers.js か onnxruntime-node）。Python は一度きりの照合にだけ使う |

## 3. 比較表

### 3.1 表

| 候補 | 許諾 | 公開 | 規模 / fp32 の重さ | 次元・MRL / 最大長 | 接頭辞 | STSB / SICK-R / JSICK | 日英 | 20NG | MMTEB 平均 / STS | Node | 判定 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `google/embeddinggemma-2`（文章部） | Apache-2.0（Gemma 4 license）※1 | 2026-09 | 文章部 270M / ONNX 1.08 GB | 768・512/256/128 / 8,192 | 課題別の接頭辞を推奨 | 87.48 / 82.20 / 84.24 | 91.26 | 48.47 | 61.4 / 74.7（技） | ONNX あり、transformers.js 4.3.1 以降 | **第一候補** |
| `Alibaba-NLP/gte-multilingual-base` | Apache-2.0 | 2024-07 | 305M / 1.22 GB（配布は F16 で 611 MB） | 768・128〜768 / 8,192 | 不要 | 86.46 / 79.34 / 80.08 | — | 50.15 | 58.3 / 72.9（b） | 第三者の ONNX のみ（許諾欄なし） | **予備** |
| `intfloat/multilingual-e5-base` | MIT | 2023-05 | 278M / 1.11 GB | 768・なし / 512 | `query: ` が要る | 85.64 / 78.51 / 81.23 | 90.30 | 35.80 | — | ONNX あり | 次点 |
| `microsoft/harrier-oss-v1-270m` | MIT（由来に疑問 ※3） | 2026-03 | 268M / 1.07 GB | 640 / 32,768 | 問いに指示文 | 87.34 / 82.06 / 84.21 | 91.25 | 60.18 | 66.5 / 75.4（技） | ONNX なし | 保留 |
| `codefuse-ai/F2LLM-v2-330M` | Apache-2.0 | 2026-03 | 334M / 1.34 GB | 896 / — | 問いに指示文 | 86.95 / 76.64 / 82.37 | 91.90 | 53.14 | 60.8 / 72.7（技） | ONNX なし | 保留 |
| `hotchpotch/bekko-embedding-v1-a25m` | MIT | 2026-07 | 123M（活性 24.9M） / 0.49 GB | 384 / — | — | — | — | — | 58.3 / 73.4（b） | ONNX あり | 保留 |
| `intfloat/multilingual-e5-small` | MIT | 2023-06 | 118M / 0.47 GB | 384・なし / 512 | `query: ` が要る | 83.59 / 78.63 / 81.42 | 84.39 | 33.36 | 56.4 / 71.7（b） | ONNX あり | 外す |
| `intfloat/multilingual-e5-large-instruct` | MIT | 2024-02 | 560M / 2.24 GB | 1024・なし / 512 | 指示文 | 88.39 / 81.73 / 82.55 | 96.52 | — | 63.2 / 76.8（技） | ONNX あり | 外す |
| `BAAI/bge-m3` | MIT | 2024-01 | 約 567M / 2.27 GB | 1024・なし / 8,192 | 不要 | 84.87 / 79.72 / 79.21 | 93.73 | — | 59.6 / 74.1（b） | ONNX あり | 外す |
| `Qwen/Qwen3-Embedding-0.6B` | Apache-2.0 | 2025-06 | 596M / 2.38 GB | 1024・32〜1024 / 32K | 問いに指示文 | 91.13 / 84.83 / 86.62 | 91.61 | 51.73 | 64.3 / 76.2（技） | — | 外す（比較用） |
| `Snowflake/snowflake-arctic-embed-m-v2.0` | Apache-2.0 | 2024-11 | 305M / 1.22 GB | 768・256 / 8,192 | 問いに `query: ` | 75.98 / 71.30 / 80.69 | 59.76 | 39.58 | — | ONNX あり、独自コード | 外す |
| `Snowflake/snowflake-arctic-embed-l-v2.0` | Apache-2.0 | 2024-11 | 568M / 2.27 GB | 1024・256 / 8,192 | 問いに `query: ` | 79.21 / 73.98 / 81.58 | 90.90 | — | 57.0 / 70.1（b） | ONNX あり | 外す |
| `ibm-granite/granite-embedding-311m-multilingual-r2` | Apache-2.0。トークナイザは Gemma 利用規約 ※2 | 2026-04 | 312M / 1.25 GB | 768 / 32,768 | — | 79.08 / 70.78 / 80.14 | 89.56 | — | 56.0 / 69.0（b） | ONNX あり | 外す |
| `ibm-granite/granite-embedding-97m-multilingual-r2` | Apache-2.0 | 2026-04 | 97M / 0.39 GB | 384 / — | — | 77.94 / 70.06 / 79.25 | 77.26 | — | 51.9 / 65.6（b） | ONNX あり | 外す |
| `nomic-ai/nomic-embed-text-v2-moe` | Apache-2.0 | 2025-02 | 475M（MoE） / 1.90 GB | 768・256 / 512 | 必須 | 83.46 / 73.84 / 81.94 | 80.09 | — | 57.6 / 71.0（技） | 独自コード | 外す |
| `google/embeddinggemma-300m` | Gemma 利用規約（同意制） | 2025-07 | 303M / 1.21 GB | 768・512/256/128 / 2,048 | 推奨 | 88.16 / 81.37 / 84.40 | 93.82 | 51.29 | 61.1 / 74.7（技） | ONNX あり（onnx-community） | 外す |
| `jinaai/jina-embeddings-v3` | CC BY-NC 4.0 | 2024-09 | 572M / 2.29 GB | — | — | — | — | — | 58.4 / 77.1（技） | 独自コード | 外す |
| `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` | Apache-2.0 | 2022-03 | 118M / 0.47 GB | 384・なし / 128 | 不要 | 84.42 / 79.61 / 69.19 | 90.41 | 40.72 | — | ONNX あり | 外す |
| `minishlab/potion-multilingual-128M` | MIT | 2025-05 | 128M（静的） / 0.51 GB | 256 / 制限なし | 不要 | 71.75 / 60.85 / 76.21 | 48.54 | 25.10 | — | 表を引くだけ | 非常用 |

- 公開は Hugging Face のリポジトリが作られた月である。
- fp32 の重さは、fp32 の ONNX があればその大きさ、なければパラメータ数 × 4 バイトで換算した。実行時のメモリはこれより大きい（未確認）。
- STSB・SICK-R・JSICK は STS の main score、日英は Tatoeba の jpn-eng、20NG は TwentyNewsgroupsClustering.v2 である。mteb の版（1.12〜2.26）も接頭辞も揃っていないので、目安である。
- MMTEB は MTEB(Multilingual, v2) の Mean(Task) と、STS 型の平均である。（技）と（b）は別の集計である。
- 「—」は値を見つけられなかったものである。
- CPU の速さの公表値は、bekko-a25m 自身のもの（Ryzen 9 7950X と OpenVINO で 134 文書/秒）のほかに見つからなかった。EG2 と GTE の CPU の速さは未確認である。

### 3.2 出典

- 許諾、次元、最大長、接頭辞：各モデルカード `https://huggingface.co/<リポジトリ>`。
- 公開日、パラメータ数、ファイルの大きさ：`https://huggingface.co/api/models/<リポジトリ>?blobs=true`。
- STSB、SICK-R、JSICK、日英、20NG：`https://github.com/embeddings-benchmark/results/tree/main/results/<org>__<name>/<revision>/` の課題ごとの JSON。例：EG2 は `google__embeddinggemma-2/914f7f89142e33e77833254d9c9b90c3cef7303b`（mteb 2.26.10）。
- （技）：EG2 の技術報告 https://arxiv.org/html/2610.37364v2 の Table 13。英語は Table 14。
- （b）：https://huggingface.co/hotchpotch/bekko-embedding-v1-a25m の「MMTEB Multilingual v2 comparison」の表（131課題、2026-06-28 時点の公式値）。
- ※1 EG2 の許諾。カード（https://huggingface.co/google/embeddinggemma-2/raw/f9972ac22e696a105c482202646979e33e4b5a1e/README.md ）の metadata は `license: apache-2.0` で、本文の License 欄は Gemma 4 license につながる。Gemma 利用規約（https://gemma.ai/resources/terms/ 。ai.google.dev/gemma/terms から転送される）は、付録に挙げたモデルにだけ及ぶと書く。付録に初代の EmbeddingGemma はあるが、EmbeddingGemma 2 はない。Gemma 4 license（https://gemma.ai/resources/apache-2/ ）の本文は Apache License 2.0 である。ただし EG2 のカードには「Deployments must adhere to the Gemma Prohibited Use Policy」という一文が残る。
- ※2 granite R2 のカードの Tokenizer Attribution 節は、トークナイザが Gemma 3 のトークナイザから派生し、その利用が Gemma 利用規約に従うと書く。
- ※3 harrier-oss-v1-270m の許諾は MIT である。しかし config は `Gemma3TextModel`（`gemma3_text`）で、パラメータ数 268,098,176 は `google/gemma-3-270m`（Gemma 利用規約、同意制）と同じである（HF API）。カードは元のモデルを書かない。Gemma 3 からの派生なら、Gemma 利用規約が及ぶ可能性がある。未確認である。

## 4. 外したもの

| モデル | 理由 |
|---|---|
| `jinaai/jina-embeddings-v3`、`jinaai/jina-embeddings-v5-text-nano` | CC BY-NC 4.0（非商用） |
| `google/embeddinggemma-300m` | Gemma 利用規約で、取得に同意が要る。質は EG2 と同程度である |
| `LiquidAI/LFM2.5-Embedding-350M` | LFM Open License v1.0。商用利用に収益の上限がある |
| `BAAI/bge-m3`、`intfloat/multilingual-e5-large-instruct`、`Snowflake/snowflake-arctic-embed-l-v2.0` | fp32 で 2.2 GB を超え、空き 2.7 GB に収まらない |
| `Qwen/Qwen3-Embedding-0.6B`、`microsoft/harrier-oss-v1-0.6b`、`perplexity-ai/pplx-embed-v1-0.6b`、`Octen/Octen-Embedding-0.6B` | 約 596M で、fp32 2.38 GB。同上。Qwen3 は質が最も高いので、開発機で比べる相手に使う |
| `nvidia/Nemotron-3-Embed-1B-BF16`（OpenMDW-1.1）、`mistralai/Mistral-Multimodal-Embed-1B`、`facebook/meta-encoder-v1`（約 28B、許諾欄なし） | 大きすぎる |
| `microsoft/bitnet-embedding-270m` | GGUF しかなく、Node の ONNX 系で動かせない |
| `dmis-lab/UltraBERT-Embed-150M` | 英語専用。独自コード |
| `MongoDB/voyage-4-nano` | 検索向けで、独自コードが要り、ONNX がない |
| `Snowflake/snowflake-arctic-embed-m-v2.0` | STS が弱く（STSB 75.98）、日英が 59.76 と低い。独自コード |
| `ibm-granite/granite-embedding-311m-multilingual-r2`、`-97m-multilingual-r2` | STS が弱い（STSB 79.08、77.94）。311m はトークナイザに Gemma 利用規約が及ぶ（※2） |
| `ibm-granite/granite-embedding-278m-multilingual`、`-107m-multilingual`（R1） | R2 に置き換えられた。最大長 512（R2 のカード） |
| `nomic-ai/nomic-embed-text-v2-moe` | 独自コード、最大 512、接頭辞が必須、fp32 1.90 GB、STS が弱い |
| `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` | 最大 128 トークンで、4文の状況が切れうる。JSICK 69.19 と日本語が弱い |
| `intfloat/multilingual-e5-small` | 軽いが、STS、日英、クラスタリングが e5-base と GTE に劣る |
| `minishlab/potion-multilingual-128M` | 静的な埋め込みで、語順を見ない。STSB 71.75、日英 48.54。原器が動かないときの仮の住所にだけ使える |

## 5. 選んだ理由

### 5.1 第一候補：EG2

1. 許諾：Apache 2.0 である（※1）。再配布も商用利用もでき、重みを自前で保管して配れる。同じ Gemma の名でも、初代（Gemma 利用規約、同意制）とは扱いが違う。
2. 質：メモリに載る候補の中で STS が最も高い（STSB 87.48、SICK-R 82.20、JSICK 84.24）。並ぶのは、メモリで外す Qwen3 と、許諾の由来が不確かな harrier だけである。日英は 91.26 で、日本語の問いを英語の状況文に寄せられる見込みがある。MMTEB は 61.4（STS 74.7、クラスタ 50.4）、英語は 68.5 である（技報の Table 13、14）。
3. VPS：文章部は 270M で、fp32 の ONNX は 1.08 GB である。うち約半分は語彙表（262,144語 × 512次元 × 4バイト ≒ 0.54 GB）で、計算に使う本体はカードの Backbone の 130M である。計算の重さは BERT-base 程度と見込む（未確認）。
4. 住所：768次元で、MRL により 512/256/128 に切れる（切ったら正規化し直す。カードの指示）。上の段の辞書を短いベクトルで作る余地がある。最大長 8,192 トークンは状況文に十分である。
5. 寿命：Google DeepMind が保守し、技術報告がある。2026-09 の公開で新しい。文章、画像、動画、音声を同じ 768 次元の空間に置くので、後の段階で状況に画像を含めたくなっても、同じ原器を使える。
6. 実行系：ONNX 版は文の埋め込み（`sentence_embedding`）を直接出す（ONNX 版カードの使用例）。transformers.js は 4.3.1 で EG2 に対応した（https://github.com/huggingface/transformers.js/releases/tag/4.3.1 ）。最新は 4.3.2 で、onnxruntime-node を 1.30.0 に固定している（https://registry.npmjs.org/@huggingface/transformers/latest ）。原器には、onnxruntime-node（最新 1.31.1）と `@huggingface/tokenizers`（最新 0.2.0）を直接使い、両方の版を原器の版に含める方がよい。数値を左右する部品を、自分で固定できるからである。

### 5.2 予備：GTE

- Apache-2.0。エンコーダで接頭辞が要らないので、接頭辞の選び方に住所が左右されない。
- STSB 86.46、20NG 50.15 は EG2 に近い。最大長 8,192、出力は 128〜768 次元で切れる（カードの使用例）。
- 2026-11-21 から transformers 5.18.0 以降が直接読めるようになり、独自コードが要らなくなった（カード）。重みは前の版から F16 で、611 MB である。
- 弱み：MMTEB の STS は 72.9 で EG2 より低い。日英の結果は結果リポジトリになかった（未確認）。Node 用の ONNX は第三者の変換（`onnx-community/gte-multilingual-base`、2024-10、許諾欄なし、fp32 1.26 GB）しかなく、その `tokenizer.json` は元と大きさもハッシュも違う。自分で変換し直すことになる見込みが高い。
- 落とす物：`Alibaba-NLP/gte-multilingual-base` の版 `6dde5e2ebcac02a5459a3cf310346901fa1dc8ff`。`model.safetensors` 610,753,338 バイト（sha256 `f5a35a10faa54da7717870af1517c9b41e9bd8e3880bc5a8e9363d4c3c63e9b0`）、`tokenizer.json` 17,082,756 バイト（sha256 `f59925fcb90c92b894cb93e51bb9b4a6105c5c249fe54ce1c704420ac39b81af`）と、小さな設定ファイル（`config.json`、`tokenizer_config.json`、`special_tokens_map.json`、`modules.json`、`sentence_bert_config.json`、`1_Pooling/config.json`）。

### 5.3 次点

- `intfloat/multilingual-e5-base`：MIT で、2023 年から広く使われ、リポジトリに ONNX がある。ただしクラスタリングが弱く（20NG 35.80）、接頭辞が要る。
- `microsoft/harrier-oss-v1-270m`：同じ大きさで質が最も高い（MMTEB 66.5、20NG 60.18）。許諾の由来（※3）が確かめられれば、第一候補を争う。ONNX がない。
- `codefuse-ai/F2LLM-v2-330M`：訓練データまで公開され、クラスタリングが強い（MMTEB のクラスタ 54.7）。ONNX がなく、問いに指示文が要る。
- `hotchpotch/bekko-embedding-v1-a25m`：活性 24.9M と軽く、ONNX がある。個人の作で、公表値が少ない。

## 6. 落とす物（第一候補）

M3 で使う `tokenizer_config.json` は下表の Git blob と照合済み。起動時の検査用に、同じファイルの SHA-256 `17bd5d6e9364ca49a534e1502076593317c298d4a663623091ed45388f004874` も記録する（2026-12-15）。

リポジトリ `onnx-community/embeddinggemma-2-ONNX`、版 `daa72c51243991dfcaf9f9137d2c573d8f7790c0`（2026-10-06 更新、Apache-2.0）。URL は `https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0/<ファイル>` である。

| ファイル | バイト | SHA-256（LFS）または git blob |
|---|---:|---|
| `onnx/model.onnx` | 421,421 | sha256 `bc47de15f81208a5c99e5ab10f746d5e33b51ea228b7dc0bef9c133a94f1c1c3` |
| `onnx/model.onnx_data` | 1,084,170,240 | sha256 `9fd452bfc6916e5a92f080f8dada35598ca4512b21c65897d4c5974d5f9630a2` |
| `tokenizer.json` | 32,170,510 | sha256 `4d777ef5bdc1aa36227abdfb77c3e49e7b9c892d16e1b6bda41c393504828be4` |
| `tokenizer_config.json` | 1,599 | blob `a9afd12fb3ca2c418fd405320ace85ad46748d03` |
| `config.json` | 5,031 | blob `b267dcb270ba41f67a8d14001bf470f23a9525fb` |
| `config_sentence_transformers.json` | 1,565 | blob `ba7dd4d5481cbaf271d5e8d1ad4271c5a45d2fd7` |
| `README.md` | 28,720 | blob `ddfe751d31ecbfe6c1ba691a5cb270ab2b5de28a` |

合計 1,116,799,086 バイト（約 1.12 GB）である。画像と音声の符号器（`onnx/vision_encoder*`、`onnx/audio_encoder*`）と、fp16、q8（`model_quantized`）、q4 の版は落とさない。`tokenizer.json` は Google の元のリポジトリと同じハッシュである。

照合用（任意）。開発機で一度だけ使い、VPS には置かない。リポジトリ `google/embeddinggemma-2`、版 `f9972ac22e696a105c482202646979e33e4b5a1e`、URL は `https://huggingface.co/google/embeddinggemma-2/resolve/f9972ac22e696a105c482202646979e33e4b5a1e/<ファイル>` である。`.gitattributes` を除く全14ファイル、合計 1,525,809,326 バイト（約 1.53 GB）である。

| ファイル | バイト | SHA-256（LFS）または git blob |
|---|---:|---|
| `model.safetensors`（BF16。画像と音声を含む 740M） | 1,488,915,288 | sha256 `197a32965d4b1105faf060417baa899e193fb73cd401f42ec9295234d5553d79` |
| `tokenizer.json` | 32,170,510 | sha256 `4d777ef5bdc1aa36227abdfb77c3e49e7b9c892d16e1b6bda41c393504828be4` |
| `tokenizer.model` | 4,689,013 | sha256 `e594c8a90eb08d8bda498ff4747977dc827ae0c3c56b5c0d41a605a22d02ef03` |
| `tokenizer_config.json` | 1,599 | blob `a9afd12fb3ca2c418fd405320ace85ad46748d03` |
| `config.json` | 4,455 | blob `dc524b2cbef566d66d8533c67dc68a6a8f5d340a` |
| `config_sentence_transformers.json` | 1,565 | blob `ba7dd4d5481cbaf271d5e8d1ad4271c5a45d2fd7` |
| `modules.json` | 413 | blob `1ab20c8ab29b8338488b415e5c09af14b742fe3d` |
| `sentence_bert_config.json` | 747 | blob `b3b98f8308641875fca1e4ddbfae5f38996bb54f` |
| `1_Pooling/config.json` | 90 | blob `2730fc1de168630e474c4066987f46d091de2189` |
| `2_Normalize/config.json` | 97 | blob `8babba92405167e8718211dc51f44fb117e423e4` |
| `preprocessor_config.json` | 511 | blob `4adff307a29874c969eda7edb5d3f07faaef879d` |
| `processor_config.json` | 1,788 | blob `63043a5a2fd2e25a2fc5336fcdaf24e515d12289` |
| `chat_template.jinja` | 1,016 | blob `8df4ab8961aa08b66b470c5adbdc51374aabb63b` |
| `README.md` | 22,234 | blob `e11bc7d84028b9b7b930884328fa7189907c4994` |

照合には、カードの指示どおり sentence-transformers と transformers の最新版を使う。使った版は記録する。

npm の部品は `onnxruntime-node`（1.31.1）と `@huggingface/tokenizers`（0.2.0）である。onnxruntime-node は入れるときに、同梱していないファイル（CUDA 用など）を取りに行く。`--onnxruntime-node-install=skip` か、環境変数 `ONNXRUNTIME_NODE_INSTALL=skip` で止める（https://github.com/microsoft/onnxruntime/blob/main/js/node/script/install.js ）。

## 7. 落とした後に確かめること

1. 完全性：LFS のファイルは SHA-256 を、小さなファイルは git blob（`git hash-object`）を、6章の値と比べる。
2. トークン化：`@huggingface/tokenizers`（JS）と Python の tokenizers で、同じ文が同じ ID の列になるか。接頭辞、BOS と EOS の付き方、日本語、200字ちょうどの文、4文をつないだ状況で見る。状況文に特殊トークンの文字列（`<bos>` や、画像の位置を示す記号など）が混じったとき、ただの文字として扱われるかも見る。
3. 元のモデルとの一致：開発機で、元の重み（sentence-transformers、fp32）と ONNX（onnxruntime、fp32）に同じ200文（英語と日本語）を通し、コサインが 0.9999 以上かを見る。ONNX 版は 2026-10-06 の変換で、Google のリポジトリは 2026-10-28 に更新されたからである。`sentence_embedding` が正規化済みかも、ここで見る。
4. 決定性：同じ入力を、1プロセスで1,000回、別プロセスで10回、スレッド数1・2・4、グラフ最適化の段階を変えて通し、fp32 のベクトルがビット単位で一致するか。バッチの大きさ（1 と 8）で値が変わるかも見る。変わるなら、住所は常に1状況ずつ計算する。
5. 機械の違い：Windows の開発機と Linux の VPS で、同じ1,000状況のベクトルの最大の差と、住所の各段で符号が変わる件数を数える。
6. メモリ：読み込んだ直後と、計算中の最大の RSS。onnxruntime のメモリアリーナの有無、外部データの読み方を変えて比べる。目安は 1.6 GB 以下である（見積もりで、未確認）。
7. 速さ：1状況あたりの p50 と p95 を、スレッド1・2・4で測る。全記憶の住所を計算し直す時間も見積もる。
8. 言い換えの近さ：50の状況それぞれに、別々のモデル（Claude、GPT、Gemini、公開モデル）が書いた言い換えと、日本語の問いを用意する。次を測る。
   - 同じ組の中と、組の間のコサインの分布
   - 言い換えが、元と同じ1段目、2段目の符号に入る割合
   - 各段で、最も近い代表点と次に近い代表点の差（境界にどれだけ近いか）
   - 日本語の問いから英語の状況を引く recall@k
   - `{n}` の記号を残すか、値に置き換えるか
   - 接頭辞（sentence similarity、clustering、なし）と次元（768、512、256）の違い

   GTE と Qwen3（開発機でだけ）も同じ試験に通し、比べる相手にする。

## 8. 残る危うさ

1. 新しいモデルである。公開から3か月で、ONNX は Google ではなく onnx-community の変換である。MTEB の結果は、今と違う版（`914f7f89…`）で計算された。
2. 許諾の文面のずれ。許諾は Apache 2.0 だが、カードは Gemma 禁止用途方針に従うよう求める一文を残す。その拘束力は未確認である。規約のページは、2026-12 の時点で ai.google.dev から gemma.ai へ移っている。
3. 接頭辞への依存。接頭辞を変えると、住所がすべて変わる。接頭辞は原器の版の一部として固定する。
4. 精度。カードは float16 を使わないように書く（値が float16 の範囲を超える）。q8 と q4 は fp32 とずれる（ONNX 版カードでは、最悪のコサインが 0.9997 と 0.988）。住所の境界で符号が変わりうるので、原器は fp32 だけとする。fp32 でも、CPU の命令の違いで小さな差が出うる（7章の5）。
5. クラスタリングは最上位ではない。MMTEB のクラスタ平均は 50.4 で、harrier（52.5）、Qwen3（52.3）、F2LLM-v2-330M（54.7）より低い（技報）。
6. 日本語だけの質は分からない。EG2 の日本語の集計値（JMTEB など）は見つからなかった。手元にあるのは JSICK 84.24 と日英 91.26 だけである。
7. 実行系の版。onnxruntime や tokenizers の版を上げると、値が変わりうる。原器の版には、重みのハッシュ、接頭辞、実行系の版、スレッド数を含める。
8. 学習データは 2025-01 までである。それより後に出た道具の名前などは、記号に置いて状況文から外す方が、住所が安定する見込みである。
9. 数値の混在。MTEB の数値は、mteb の版、接頭辞、集計がまちまちである。（技）と（b）も別の表である。1〜2点の差は当てにならない。
10. 予備の GTE に切り替えるときは、ONNX を自分で作ることになる。その変換の手順と版も、原器の版に含める。

## 9. 落とした後の測定（2026-12-08）

- 機械：開発機（Windows 11、Core i9-12900K、24論理CPU、メモリ 64 GB）。VPS ではまだ測っていない。
- 部品：Node 24.16.0、onnxruntime-node 1.31.1、`@huggingface/tokenizers` 0.2.0。重みは6章の7ファイルで、ハッシュはすべて一致した。
- 測定の道具と結果は `lab/reference-model/` にある（木の本体の依存には入れない）。7章の番号に沿って書く。

### 9.1 まとめ

1. **原器として使える。** ただし条件が3つ付く。トークナイザから追加トークンの一覧を外すこと（9.3）。1状況ずつ計算すること（9.4）。記号の値を文に戻してから埋め込むこと（9.7）。
2. **接頭辞は、1章の2案より、検索用の組が少し良かった。** 記録に `title: none | text: `、問いに `task: search result | query: ` を付ける。1つのベクトルで、住所と検索の両方に使える。
3. **書き方が最も効いた。** 同じ状況の言い換えが他の状況と分かれる割合は、自由な書き方で 0.48〜0.64、eiwa の形（SPEC 3.2）に揃えると 0.89〜0.96 だった。接頭辞と次元の差は、これよりずっと小さい。
4. **住所は「同じ状況の名前」にはならない見込みである。** 言い換えどうしの近さと、似た別の状況との近さの差が小さい。深い段では言い換えが別の枝に分かれるはずである。住所は「近くを探すための索引」として使い、検索はベクトルの近さで近い枝もまとめて見る（9.7の6）。

### 9.2 動かし方で分かったこと

- この ONNX は入力を5つとる。`input_ids`、`attention_mask`、`image_features`、`video_features`、`audio_features` である。文章だけを埋め込むときも後の3つが要る。無いと `input 'image_features' is missing in 'feeds'.` で止まる。形 `[0, 512]` の空の float32 を渡すと動く。
- 出力 `sentence_embedding` は768次元で、ノルムは1である。
- グラフは変換の時点で融合済みである（`SimplifiedLayerNormalization`、`RotaryEmbedding` などを含む）。

### 9.3 トークン化（7章の2）

- 公開のままのトークナイザは、文の中にある特殊トークンの文字列（24個。`<bos>`、`<eos>`、`<|turn>`、`<|image|>` など）を、制御トークンとして読む。
- そのうち `<|image|>`、`<|audio|>`、`<|video|>` の3つは、文に書いてあるだけで推論が止まる。Gather ノード `/model/multimodal_merge/Gather` の範囲外エラーである。画像などの特徴量を、その記号の位置に差し込む作りだからと考える。記録の文や記号にこの文字列があると、住所の計算が止まる。残りの21個は止まらないが、別の意味のトークンになる（同じ文とのコサインは 0.985〜0.997）。
- 対策：`tokenizer.json` から `added_tokens` の一覧を外して読み込む。24個とも普通の文字に分かれ、制御トークンにならなかった。普通の文の ID の列は、公開のままのものと同じだった。`<bos>` と `<eos>` は両端に付く。念のため、計算の前に「文の内側に制御トークンが無いこと」を確かめ、あれば止める（`lab/reference-model/model.mjs` の `encodeIds`）。
- 木の検査との関係：`<|…|>` の形は、文では拒否、記号では保留になる（SPEC 9章）。保留を人が解けば、記号には入りうる。記号の値は住所の入力に戻すので（9.7）、トークナイザ側の対策も要る。
- 空白と大文字：二重の空白、末尾の空白、文頭の大文字、文末の句点で、ベクトルはわずかに変わる（1 − コサインが 0.0003〜0.0013）。言い換えの差（0.06〜0.11）より2桁小さいので、空白を整える処理は入れない案とする。
- 長さ：接頭辞は8トークンである。739字の4文で152トークンだった。上限の8,192には遠い。
- まだ：Python の tokenizers との一致（Python を使っていない）。

### 9.4 決定性（7章の4）

16の文（短い文、日本語、特殊トークンの文字列を含む文、739字の4文）で測った。基準は、1スレッド、最適化 all、1文ずつである。

| 条件 | 結果 |
|---|---|
| 同じプロセスで同じ文を1,000回（長い文は200回） | 出力は1種類だった |
| 別のプロセス（3回） | 16文とも、ビット単位で一致した |
| スレッド 1・2・4・8・16 | 16文とも一致した |
| グラフ最適化 disabled・basic・extended・all | 16文とも一致した。ただし段階による違いは、実行されたノードが 1,068 か 1,066 かだけだった。最適化の影響を調べたことには、ほとんどならない |
| 8文ずつ、詰め物をしたバッチ | 一致しなかった（16文中0〜3文だけ一致）。差は最大で 1.8×10⁻⁷、1 − コサインは 2×10⁻¹³ |

- この機械では、1状況ずつ計算すれば、ビット単位で再現する。スレッド数は結果を変えない。バッチにすると最下位のビットが変わるので、住所は1状況ずつ計算する。
- 7章の5（Linux の VPS との比較）はまだである。CPU の命令（AVX2 か AVX-512 か）によって、別の計算の部品が選ばれうる。住所は木が1か所で計算する派生なので、機械による差は「木が計算し直すと、境界の近くの住所が変わりうる」という問題になる。

### 9.5 メモリ（7章の6）

- 1プロセスの RSS は、トークナイザを読んだ後に約340 MB、セッションを作った後に約895 MB、計算中の最大で 920〜1,010 MB だった。見積もり（1.6 GB 以下）に収まる。
- トークナイザが約280 MB を占める。32 MB の `tokenizer.json` を、JS のオブジェクトに広げるためである。
- 設計への影響：MCP のサーバーは接続ごとに1プロセスである。各プロセスがモデルを読むと、接続の数 × 約1 GB になる。VPS では、原器を1つの常駐プロセスに置き、他のプロセスから呼ぶ形にする。

### 9.6 速さ（7章の7）

| スレッド | 短い文（31トークン） p50 / p95 | 長い状況（152トークン） p50 / p95 | 読み込み（トークナイザ + セッション） |
|---|---|---|---|
| 1 | 136 / 228 ms | 616 / 838 ms | 0.9 + 0.7 s |
| 2 | 104 / 125 ms | 422 / 494 ms | 1.1 + 0.9 s |
| 4 | 60 / 73 ms | 241 / 295 ms | 1.0 + 0.9 s |
| 8 | 49 / 67 ms | 165 / 261 ms | 1.3 + 1.1 s |

- 開発機の値である。VPS（4 vCPU）では遅くなるはずで、まだ測っていない。
- 全記憶の住所を計算し直す時間は、1スレッドで1件 0.14〜0.62 秒なので、1万件で 23分〜1.7時間と見込む。

### 9.7 言い換えの近さ（7章の8）

**試験の作り**（`lab/reference-model/paraphrases.json`）

- 24の状況を、似た状況の組（双子）12組で作った。たとえば「PowerShell 5.1 から node に渡す JSON の引用符が消える」と「PowerShell 5.1 の Out-File で書いた JSON を Node が読めない」である。双子は語と話題を共有するが、別の状況である。
- 各状況に、次のものを用意した。eiwa の形の記録（`{n}` と記号）。自由な書き方の言い換え3つ（整った文、長い語り、ログの断片のような語の並び）。eiwa の形の言い換え2つ。英語の問い。日本語の問い。決め手になる語（エラー名や道具名）を避けた英語の問い。
- **限界**：すべて1つのモデル（claude-opus-5-5）が書いた。7章の8が求める「別々のモデルが書いた言い換え」ではない。数も50ではなく24である。

**指標**

- nn：最も近い別の記録が、同じ状況のものである割合
- 分離：自分の状況の言い換えがすべて、他のどの状況の記録よりも近い記録の割合
- 双子分離：同じことを、双子の状況だけに対して見たもの
- 余白：（最も遠い自分の言い換え）−（最も近い他の状況の記録）の中央値。正なら分かれている

**結果**（768次元。記号は値に戻した）

| 方式 | 書き方 | nn | 分離 | 双子分離 | 余白 | 平均コサイン（同じ / 双子 / 他） |
|---|---|---|---|---|---|---|
| lex/0（今の代用） | 自由 | 0.84 | 0.17 | 0.25 | −0.093 | — |
| lex/0 | eiwa の形 | 0.89 | 0.60 | 0.64 | 0.059 | — |
| EG2 sentence similarity | 自由 | 0.91 | 0.52 | 0.57 | 0.001 | 0.89 / 0.85 / 0.79 |
| EG2 sentence similarity | eiwa の形 | 0.99 | 0.92 | 0.94 | 0.036 | 0.94 / 0.87 / 0.80 |
| EG2 clustering | 自由 | 0.95 | 0.50 | 0.54 | 0.000 | 0.90 / 0.85 / 0.76 |
| EG2 clustering | eiwa の形 | 1.00 | 0.94 | 0.94 | 0.043 | 0.95 / 0.88 / 0.76 |
| EG2 接頭辞なし | 自由 | 0.93 | 0.48 | 0.57 | −0.003 | 0.82 / 0.75 / 0.66 |
| EG2 接頭辞なし | eiwa の形 | 1.00 | 0.89 | 0.96 | 0.073 | 0.90 / 0.78 / 0.66 |
| EG2 検索用（記録に document） | 自由 | 0.94 | 0.60 | 0.69 | 0.016 | 0.84 / 0.76 / 0.66 |
| EG2 検索用（記録に document） | eiwa の形 | 1.00 | 0.96 | 0.96 | 0.071 | 0.90 / 0.79 / 0.65 |

**分かったこと**

1. **書き方が最も効く。** 自由な書き方では、記録の半分ほどで、自分の言い換えのどれかより近い「他の状況の記録」がある。eiwa の形に揃えると、分離は 0.89〜0.96 に上がる。lex/0 も同じ向きに上がる（0.17 → 0.60）。ただし eiwa の形の言い換えは、同じモデルが同じ時に書いたので、互いに似すぎている恐れがある。
2. **記号は値に戻してから埋め込む。** EG2 sentence similarity、自由な書き方での分離は、`{n}` を残すと 0.39、消すと 0.42、値に戻すと 0.52 だった。lex/0 でも同じ順だった。書き手がある文字列を記号に置くか文に書くかは任意なので、値に戻すと、その違いが住所に響かない。
3. **接頭辞の差は小さい。** 検索用の組が、どちらの書き方でも最も良かった。ただし差は記録3〜8件ぶんで、この数では確かとは言えない。
4. **次元。** 512 と 256 は 768 と同じくらいで、128 で分離が下がった（検索用、自由な書き方で 0.60 / 0.64 / 0.61 / 0.53）。住所の辞書は先頭256次元で作れる見込みである。
5. **問いからの検索は、24状況では差が出なかった。** EG2 は、英語の問い、日本語の問い、決め手の語を避けた問いのどれでも、ほぼ1位で正しい状況を引いた（1位に入る割合 0.96〜1.00）。lex/0 も英語の問いでは 0.92〜1.00 だった。日本語の問いでは 0.42〜0.83、決め手を避けた問いでは 0.79〜0.96 である。日本語の問いにも、英字の道具名やエラー名が混じるからである。候補が24では易しすぎる。違いを見るには、記録を数百以上に増やす必要がある。
6. **住所の段への含意。** 自由な書き方では、平均コサインが「言い換え」0.89 に対し「双子」0.85 で、差が小さい。256個の代表点で空間を切ると、深い段では言い換えが別の枝に分かれるはずである。参考として、中心をそろえた空間を無作為な8枚の平面で256区画に切ったとき、同じ状況の2文が同じ区画に入る見込みは、自由な書き方で 0.04〜0.07、eiwa の形で 0.12〜0.17 だった（双子は 0.01〜0.04、他は 0.00）。学習した辞書は無作為な平面より良いが、どれだけ良いかは、実際の記憶で辞書を作るまで分からない。したがって、SPEC 6.2 の「住所の完全一致に頼らず、近い枝も合わせて見る」は、任意ではなく必須である。

### 9.8 まだしていないこと

- 7章の3：元の重みとの一致。Google の重み（1.53 GB）と Python が要る。まだ許可を得ていない。
- 7章の5：Linux の VPS との比較。本番の VPS で動かすことになるので、事前に確認が要る。
- 7章の2の一部：Python の tokenizers との一致。
- 7章の8の一部：別々のモデルが書いた言い換え、50状況、GTE と Qwen3 との比較、辞書の段ごとの符号の一致（辞書がまだない）。

### 9.9 原器の版の案（決めるのは利用者）

| 項目 | 案 |
|---|---|
| 重み | `onnx-community/embeddinggemma-2-ONNX`、revision `daa72c51243991dfcaf9f9137d2c573d8f7790c0`、fp32、6章のハッシュ |
| 実行系 | onnxruntime-node 1.31.1、CPU。1状況ずつ計算し、バッチにしない。スレッド数は結果を変えないので自由 |
| トークナイザ | `@huggingface/tokenizers` 0.2.0。`tokenizer.json` から `added_tokens` を外して読む。文の内側に制御トークンが出たら止める |
| 入力（住所） | `situation` の各文の `{n}` を記号の値に戻し、半角空白1つでつなぐ。前に `title: none \| text: ` を付ける |
| 入力（問い） | 前に `task: search result \| query: ` を付ける |
| 出力 | `sentence_embedding` の768次元。住所の辞書には、先頭256次元を正規化し直したものを使う案 |
| 固定する時期 | 実際の記憶が数百件たまり、別の機械でも同じ値が出ることを測ってから（10章。2026-12-15 の持ち主の決定） |

## 10. 決定（2026-12-15）

持ち主の言葉（2026-12-15、開発計画の問い4への答え）：「原器はEmbeddingGemma 2の案を採用して使ってよい。固定は記憶がたまって別の機械でも測ってから」

- **採用（案）**：9.9 の版の案のとおり、EG2 の文章部を原器として使う。木の `recall` を、この原器のベクトルの近さに替える（開発計画の M3）。
- **凍結はまだ**：版、接頭辞、入力の作り方、辞書は、まだ変えてよい。変えたら、各ノードがベクトルと住所を計算し直す。住所とベクトルは各ノードで計算し直せる索引であり、正本にも記録簿にも入れない（SPEC 原則3、7.2、17.11）。
- **凍結の条件**：次の2つを満たしてから、持ち主に凍結を諮る。
  1. 実際の記憶が数百件たまっている（仮の辞書を作り、意味の検索が lex/0 より良いことを、特に日本語の問いで数字で示せる量）。
  2. 別の機械（VPS などの Linux を含む）でも、同じ入力から同じ値が出ることを測った（7章の5、9.4）。
- 予備の GTE は、凍結までに EG2 で困ることが見つかったときに比べ直す。
