# 分层贴纸套件工作台

供馆校工作台验收一套虚构的分层贴纸。分装材料可以来自不同的批次，只有实际收到的原件和工作台版号匹配，再核对部件位置、上下层支撑与试贴时的动作，才可出具交接凭据。

使用 `npm run build` 编译，`npm test` 运行测试，`npm run acceptance` 复核一次从收件、拼装到凭据查阅的流程。编译后使用 `node dist/src/main.js help` 查看所有命令。功能使用合成图层和本地文件。

## 来件和工作台

`pack` 从描述文件生成层文件，`inspect` 可查版号、层次和部件。每层的描述包含 edition、layer 和 pieces。部件包含 id、x、y、width、height 和 under，第一层没有下方支撑件时 under 为 0。工作台说明含 edition、width、height 及分层 required，标明必须拼装的部件号。

到件清单的每项有 serial、claimedLayer、claimedEdition、file。`inventory` 区分正确到件、内容冲突、旧版和缺件。`pack-lot` 将原件按目录装箱，`lot` 对照目录和实际字节。目录完整但来件未收全时，已完成原件和截断原件的范围分别列出。

## 试贴和复检

`trial` 根据工作台、原件和试贴动作回查是否能拼装。试贴依次登记 index、participant、kind、layer、piece 和 fingerprint。kind 为 place、review 或 remove。试贴采用的原件应与本轮选择一致。部件撤下后重新安装，需要新的复检。`rework` 可查导致其他层暂时无法继续的上游缺件。

`issue` 仅签发已完成的试贴凭据。`verify` 独立打开并复算。用 `area` 查验这些部件的原始覆盖，用 `surface` 查看试贴成品的实际最上层，用 `pick` 查位置下的部件。用 `compare` 或 `review-change` 对比新旧版。每版的实际来件与试贴都独立保留。

独立复检时，记录核查的人、对应的试贴动作及层原件。用 `reinspect` 整理每件的独立复检结果。`send-show` 只放行已独立复检的展示材料，`receive-show` 可以按接收点打开交接件并核对结果。摘要校验用于发现来件变化。

## 小窗复核与支撑依据

`window-review`（别名 `review-window`）对同一组小窗同时返回三类结果：`coverage` 是逐格归并后的可见覆盖和面积，`support` 是沿 `under` 关系回溯的支撑链、当前撤下/损坏/复检状态、阻断原因及受影响上层，`resources` 是本次冷启动实际读取的字节计数。支撑链不会因为底层部件不在小窗内而被截断；窗外底件仍会给出坐标、来源指纹和原件记录证据。

窗位文件可以是矩形数组，也可以是 `{"windows":[...],"station":"north","edition":4,"removed":[{"layer":"A","piece":1}]}`。`removed` 表示查阅当下的撤下状态；打开历史 `KRC1` 凭据或 `KDX1` 交接包时，默认按签发/交接当时的试贴动作、原件摘要和复检结论复算，不把后来的撤下混入历史结论。

大规模密集套件使用 `window-pack SHOW_LIST OUTPUT` 生成带部件索引的 `WND1` 小窗包（清单格式与 `send-show` 相同），或用 `window-index RECEIPT OUTPUT [NOTES]` 为单个凭据建索引。查询 `WND1` 时只按索引读取相关部件的 14 字节原件记录、所在层文件头和尾部摘要；无关材料扩大十倍不会使 `resources.originalBytesRead` 同步扩大。某个支撑记录损坏时，结果会指出依赖它的上层；同一请求中不依赖该记录的其他窗位仍返回覆盖和复核结论。

`npm run window-acceptance` 会生成均匀和密集重叠两种摆法、十倍无关材料、窗外底件替换、单记录损坏隔离以及两版交接包复算，并断言覆盖、支撑结论和读取资源一起满足要求。
