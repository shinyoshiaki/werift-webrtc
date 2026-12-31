//! Which worker a session gets, against a simple model, and the life of the
//! workers. Replay with `WERIFT_NATIVE_POOL_SEED=N WERIFT_NATIVE_POOL_SEEDS=1`.

use std::sync::mpsc::channel;
use std::time::{Duration, Instant};

use super::*;
use crate::testing::{self, env, pool, Random};
use crate::TurnServerDriver;

fn config(max_workers: usize, max_replacements: usize) -> WorkerPoolConfig {
    WorkerPoolConfig {
        max_workers: NonZeroUsize::new(max_workers).unwrap(),
        max_replacements,
    }
}

fn seeds(default: u64) -> std::ops::Range<u64> {
    let first = env("WERIFT_NATIVE_POOL_SEED", 1);
    first..first + env("WERIFT_NATIVE_POOL_SEEDS", default)
}

/// The rules written as plainly as possible: every worker ever started, with
/// its sessions, or `None` once it is lost.
struct Model {
    workers: Vec<Option<usize>>,
    max_workers: usize,
    max_created: usize,
}

impl Model {
    fn new(max_workers: usize, max_replacements: usize) -> Self {
        Self {
            workers: vec![],
            max_workers,
            max_created: max_workers + max_replacements,
        }
    }

    fn live(&self) -> usize {
        self.workers.iter().flatten().count()
    }

    /// The worker of a new session.
    fn start(&mut self) -> Option<usize> {
        let free = self.workers.iter().position(|sessions| *sessions == Some(0));
        let worker = if free.is_some() {
            free
        } else if self.live() < self.max_workers && self.workers.len() < self.max_created {
            self.workers.push(Some(0));
            Some(self.workers.len() - 1)
        } else {
            let fewest = self.workers.iter().flatten().min().copied();
            fewest.and_then(|fewest| self.workers.iter().position(|s| *s == Some(fewest)))
        };
        if let Some(worker) = worker {
            *self.workers[worker].as_mut().unwrap() += 1;
        }
        worker
    }

    fn stop(&mut self, worker: usize) {
        if let Some(sessions) = &mut self.workers[worker] {
            *sessions -= 1;
        }
    }

    fn stats(&self) -> WorkerPoolStats {
        WorkerPoolStats {
            live: self.live(),
            idle: self.workers.iter().filter(|s| **s == Some(0)).count(),
            quarantined: self.workers.len() - self.live(),
            created: self.workers.len(),
            sessions: self.workers.iter().flatten().sum(),
        }
    }
}

#[test]
fn any_order_of_starts_stops_and_failures_follows_the_rules() {
    let (mut shared, mut refused) = (0, 0);
    for seed in seeds(2000) {
        // Arrange: 小さな上限と、空のプール
        let mut random = Random::seeded(seed);
        let (max_workers, max_replacements) = (1 + random.below(4), random.below(4));
        let mut assignment = Assignment::new(config(max_workers, max_replacements));
        let mut model = Model::new(max_workers, max_replacements);
        let mut sessions: Vec<usize> = vec![];
        for step in 0..40 {
            let what = format!("seed {seed} step {step}");
            match random.below(8) {
                // Act: 開始する
                0..4 => {
                    let before = assignment.created;
                    let choice = assignment.reserve();
                    let expected = model.start();
                    // Assert: モデルと同じワーカーになり、新しく作るときだけ New になる
                    let worker = choice.map(|choice| match choice {
                        Choice::Existing(worker) => {
                            assert_eq!(assignment.created, before, "{what}");
                            worker
                        }
                        Choice::New(worker) => {
                            assert_eq!(assignment.created, before + 1, "{what}");
                            worker
                        }
                    });
                    assert_eq!(worker, expected, "{what}");
                    shared += usize::from(model.stats().sessions > model.live());
                    refused += usize::from(worker.is_none());
                    sessions.extend(worker);
                }
                // Act: 停止する（隔離されたワーカーのセッションも、後から停止される）
                4..7 if !sessions.is_empty() => {
                    let worker = sessions.swap_remove(random.below(sessions.len()));
                    assignment.release(worker);
                    model.stop(worker);
                }
                // Act: ワーカーが 1 つ失われる
                7 if !model.workers.is_empty() => {
                    let worker = random.below(model.workers.len());
                    assignment.quarantine(worker);
                    model.workers[worker] = None;
                }
                _ => {}
            }
            // Assert: 本数と生成回数が一致し、上限を超えない
            let stats = assignment.stats();
            assert_eq!(stats, model.stats(), "{what}");
            assert!(stats.live <= max_workers, "{what}");
            assert!(stats.created <= max_workers + max_replacements, "{what}");
        }
    }
    // Assert: 多重化も、置換上限による拒否も通っている
    if env("WERIFT_NATIVE_POOL_SEEDS", 2000) >= 1000 {
        assert!(shared > 1000 && refused > 100, "{shared} {refused}");
    }
}

#[test]
fn a_thread_that_could_not_start_is_not_counted() {
    // Arrange: 1 本だけ作れるプール
    let mut assignment = Assignment::new(config(1, 0));
    assert_eq!(assignment.reserve(), Some(Choice::New(0)));
    // Act: OS が thread を作れなかった
    assignment.not_created(0);
    // Assert: 何も残らず、もう一度作れる
    assert_eq!(assignment.stats(), WorkerPoolStats::default());
    assert_eq!(assignment.reserve(), Some(Choice::New(1)));
}

/// Starts and stops from several threads at once. Between the rounds the pool
/// must look as if they had come one after another.
#[test]
fn starts_and_stops_at_the_same_time_follow_the_rules() {
    for seed in seeds(40) {
        // Arrange
        let mut random = Random::seeded(seed);
        let max_workers = 1 + random.below(3);
        let pool = pool(max_workers, 0);
        let mut model = Model::new(max_workers, 0);
        let mut held: Vec<TurnServerDriver> = vec![];
        for round in 0..6 {
            let what = format!("seed {seed} round {round}");
            // Act: ランダムに選んだセッションを、並行して停止する
            let stopped: Vec<_> = (0..random.below(held.len() + 1))
                .map(|_| held.swap_remove(random.below(held.len())))
                .collect();
            for driver in &stopped {
                model.stop(driver.worker());
            }
            thread::scope(|scope| {
                for driver in stopped {
                    scope.spawn(move || drop(driver));
                }
            });
            // Assert: 停止が戻った時点で、場所はすべて返っている
            assert_eq!(pool.stats(), model.stats(), "{what}");
            // Act: 並行して開始する
            let starts = 1 + random.below(5);
            thread::scope(|scope| {
                let threads: Vec<_> = (0..starts)
                    .map(|_| scope.spawn(|| testing::driver(&pool)))
                    .collect();
                held.extend(threads.into_iter().map(|thread| thread.join().unwrap()));
            });
            // Assert: 順に開始したときと、ワーカーごとの数が同じになる
            for _ in 0..starts {
                model.start();
            }
            assert_eq!(pool.stats(), model.stats(), "{what}");
            let mut counts = vec![0; model.workers.len()];
            for driver in &held {
                counts[driver.worker()] += 1;
            }
            let expected: Vec<_> = model.workers.iter().map(|s| s.unwrap()).collect();
            assert_eq!(counts, expected, "{what}");
        }
    }
}

/// Starts and stops that overlap, so that only the limits can be checked.
#[test]
fn the_limits_hold_while_sessions_come_and_go() {
    // Arrange
    let pool = pool(3, 0);
    // Act: 8 つの thread が、開始と停止を繰り返す
    thread::scope(|scope| {
        for seed in 1..=8 {
            let pool = &pool;
            scope.spawn(move || {
                let mut random = Random::seeded(seed);
                let mut held = vec![];
                for _ in 0..40 {
                    if random.below(2) == 0 {
                        held.push(testing::driver(pool));
                    } else {
                        held.pop();
                    }
                    // Assert: いつ見ても上限以下で、自分のセッションは数えられている
                    let stats = pool.stats();
                    assert!(stats.live <= 3 && stats.created <= 3, "{stats:?}");
                    assert!(stats.sessions >= held.len(), "{stats:?}");
                }
            });
        }
    });
    // Assert: 最後には、すべて空く
    let stats = pool.stats();
    assert_eq!((stats.sessions, stats.idle), (0, stats.live));
}

#[test]
fn traps_are_replaced_up_to_the_limit() {
    // Arrange: 2 本まで、作り直しは 1 回まで
    let pool = pool(2, 1);
    let (first, second) = (testing::driver(&pool), testing::driver(&pool));
    // Act: 1 本を trap させる
    first.trap();
    // Assert: 新しいワーカーで再開できる
    let third = testing::driver(&pool);
    assert_eq!(third.worker(), 2);
    // Act: 作り直したワーカーも trap させる
    third.trap();
    // Assert: もう作れないので、残りの 1 本に多重化する
    let fourth = testing::driver(&pool);
    assert_eq!(fourth.worker(), second.worker());
    let stats = pool.stats();
    assert_eq!(
        (stats.live, stats.quarantined, stats.created, stats.sessions),
        (1, 2, 3, 2)
    );
    // Act: 最後の 1 本も trap させる
    second.trap();
    // Assert: 使えるワーカーがないというエラーになる
    assert_eq!(
        TurnServerDriver::spawn_on(&pool, &testing::config()).err(),
        Some(Error::NoWorker)
    );
    // Act / Assert: 失われたセッションの破棄も戻る
    testing::within("drop", move || drop((first, second, third, fourth)));
    assert_eq!(pool.stats().sessions, 0);
}

#[test]
fn the_workers_of_a_dropped_pool_end_after_the_last_session() {
    // Arrange: ワーカーの上で thread ごとの値を作り、thread の終了を知る
    let pool = pool(2, 0);
    let (first, second) = (testing::driver(&pool), testing::driver(&pool));
    let (sender, ended) = channel::<()>();
    first.at_thread_exit(sender);
    // Act: プールを捨てても、セッションは動き続ける
    drop(pool);
    // Assert: 残ったセッションは応答し、ワーカーの thread は終わらない
    assert_eq!(first.handle_timer(0.0, &mut Vec::new()), Ok(()));
    drop(second);
    assert!(ended.recv_timeout(Duration::from_millis(50)).is_err());
    // Act: 最後のセッションも終える
    let deadline = Instant::now() + testing::LIMIT;
    drop(first);
    // Assert: thread が終わる
    let result = ended.recv_timeout(deadline.saturating_duration_since(Instant::now()));
    assert_eq!(result, Err(std::sync::mpsc::RecvTimeoutError::Disconnected));
}
