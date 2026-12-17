#!/usr/bin/env node
// dsh-about 运行期数据残留清理（Windows / 任意有 node 的环境）。
//
// 何时需要：当前 npm 7+ 与 pnpm 不会执行依赖包自身的 postuninstall 生命周期，
// `dsh plugin --profile <name> remove <本包>` 也不会触发清理，因此正常卸载后需要
// 手动运行本脚本（或 POSIX 下的 scripts/uninstall.sh）。脚本清理前会检查其他
// profile 是否仍声明本包、是否存在活动更新/看护任务，避免误删共享数据。
//
// 用法：
//   node scripts/uninstall.mjs                        # Windows / 任意有 node 的环境
//   bash scripts/uninstall.sh                         # POSIX（等价实现）
//   set DSH_HOME=D:\some\.dsh && node scripts/uninstall.mjs   # 覆盖数据目录（可选）
//
// 清理目标（$DSH_HOME/dsh-about/、dsh-about-restart.log、dsh-watchdog.log、看护锁
// 文件，以及三类残留包实体目录）与「仅当没有任何 profile 仍声明本包时才删」的安全
// 守则，直接复用卸载钩子的实现：钩子与兜底共用同一份逻辑，避免两条路径对同一份
// 数据做出不同判断。postuninstall.js 的对外行为未做任何改动，本文件只是它的
// 可执行入口。
import "./postuninstall.js";
