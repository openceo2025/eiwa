# 原器の候補を測る道具

SPEC.md 13章の2と docs/reference-model-candidates.md の7章・9章のための測定である。木の本体（`src/`）とは別のパッケージで、本体の依存には入れない。

## 準備

1. 重みを `models/onnx-community--embeddinggemma-2-ONNX/daa72c51243991dfcaf9f9137d2c573d8f7790c0/` に置く。ファイルとハッシュは docs/reference-model-candidates.md の6章にある。
2. このフォルダで `npm install --ignore-scripts` を実行する。

## 道具

| ファイル | 測るもの | 結果 |
|---|---|---|
| `model.mjs` | 共通の部品。追加トークンを外したトークナイザ、空の画像・動画・音声の入力、1状況ずつの計算 | — |
| `inputs.mjs` | 文章だけで動かすのに要る入力 | `results/inputs.txt` |
| `special.mjs` | 文の中の特殊トークンの文字列（`published` と `plain` で比べる） | `results/special-*.txt` |
| `plain-check.mjs` | 追加トークンを外したトークナイザが、普通の文を同じ ID にするか | `results/plain-check.txt` |
| `determinism.mjs` | 繰り返し、別プロセス、スレッド数、最適化の段階、バッチでのビット単位の一致 | `results/determinism.json` |
| `optnodes.mjs` | 最適化の段階ごとに実行されたノードの数（引数はプロファイルを書くフォルダ） | `results/optnodes.txt` |
| `resources.mjs` | メモリと速さ（スレッド 1・2・4・8） | `results/resources.json` |
| `closeness.mjs` | 言い換えの近さ。lex/0 との比較 | `results/closeness.json` |
| `paraphrases.json` | 言い換えの試験の文（24状況） | — |
| `texts.mjs` | 決定性と速さに使う16の文 | — |

結果の数値は開発機（Windows 11）のものである。
