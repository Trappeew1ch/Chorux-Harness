# Computer-Use Benchmark Report (compare)

- OS: macOS 26.6.2 (25G83) | Chip: Apple M5 | RAM: 16.0 GB | Power: Battery Power
- Browser: Google Chrome 159.0.8154.59 | Bun: 1.4.4 | Head: 25c0b6e | DirtyHash: `a5cf87a5397f`
- Seed: 20261215 | Network: loopback-only | Warm per cell: 10 (p99Sufficient=false)

| Group | Success | 95% CI | p50 ms | p95 ms | sleep p50 | snapshot p50 | transport p50 | verify p50 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| browser_batch_default_120|cold|a=10|delay=40|deb=0 | 3/5 (60.0%) | [23.1%, 88.2%] | 1992.26 | 2048.12 | 1209.95 | 5.14 | 128.19 | 0 |
| browser_batch_zero_delay|cold|a=10|delay=40|deb=0 | 0/5 (0.0%) | [0.0%, 43.5%] | 0 | 0 | 0 | 0 | 0 | 0 |
| verified_batch|cold|a=10|delay=40|deb=0 | 5/5 (100.0%) | [56.5%, 100.0%] | 625.04 | 705.33 | 0 | 0 | 17.19 | 51.06 |
| browser_batch_default_120|warm|a=1|delay=0|deb=0 | 10/10 (100.0%) | [72.3%, 100.0%] | 157.18 | 168.67 | 121.03 | 1.89 | 15.74 | 0 |
| verified_batch|warm|a=5|delay=700|deb=0 | 10/10 (100.0%) | [72.3%, 100.0%] | 740.9 | 753.78 | 0 | 0 | 12.22 | 704.74 |
| verified_batch|warm|a=5|delay=180|deb=0 | 10/10 (100.0%) | [72.3%, 100.0%] | 218.95 | 235.57 | 0 | 0 | 9.86 | 184.68 |
| browser_batch_default_120|warm|a=5|delay=180|deb=0 | 0/10 (0.0%) | [0.0%, 27.8%] | 0 | 0 | 0 | 0 | 0 | 0 |
| verified_batch|warm|a=1|delay=0|deb=0 | 10/10 (100.0%) | [72.3%, 100.0%] | 49.19 | 53.9 | 0 | 0 | 11.18 | 16.86 |
| browser_batch_zero_delay|warm|a=10|delay=0|deb=0 | 10/10 (100.0%) | [72.3%, 100.0%] | 211.11 | 253.98 | 0 | 2.97 | 176.24 | 0 |
| verified_batch|warm|a=5|delay=0|deb=60 | 10/10 (100.0%) | [72.3%, 100.0%] | 339.82 | 352.47 | 0 | 0 | 5.72 | 311.07 |
| verified_batch|warm|a=5|delay=0|deb=0 | 10/10 (100.0%) | [72.3%, 100.0%] | 55.78 | 66.68 | 0 | 0 | 15.81 | 19.37 |
| verified_batch|warm|a=10|delay=0|deb=0 | 10/10 (100.0%) | [72.3%, 100.0%] | 66.67 | 90.32 | 0 | 0 | 16.94 | 22.03 |
| browser_batch_zero_delay|warm|a=1|delay=0|deb=0 | 10/10 (100.0%) | [72.3%, 100.0%] | 46.53 | 89.89 | 0 | 1.71 | 28.32 | 0 |
| browser_batch_default_120|warm|a=5|delay=700|deb=0 | 0/10 (0.0%) | [0.0%, 27.8%] | 0 | 0 | 0 | 0 | 0 | 0 |
| browser_batch_zero_delay|warm|a=5|delay=40|deb=0 | 0/10 (0.0%) | [0.0%, 27.8%] | 0 | 0 | 0 | 0 | 0 | 0 |
| verified_batch|warm|a=5|delay=40|deb=0 | 10/10 (100.0%) | [72.3%, 100.0%] | 82.25 | 91.69 | 0 | 0 | 12.22 | 45.2 |
| browser_batch_default_120|warm|a=5|delay=0|deb=0 | 10/10 (100.0%) | [72.3%, 100.0%] | 727.64 | 767.51 | 604.36 | 3.87 | 96 | 0 |
| browser_batch_default_120|warm|a=10|delay=0|deb=0 | 10/10 (100.0%) | [72.3%, 100.0%] | 1371.87 | 1416.95 | 1208.97 | 4.87 | 126.59 | 0 |
| browser_batch_default_120|warm|a=5|delay=40|deb=0 | 1/10 (10.0%) | [1.8%, 40.4%] | 722.1 | 722.1 | 603.8 | 5.47 | 94.41 | 0 |
| browser_batch_zero_delay|warm|a=5|delay=180|deb=0 | 0/10 (0.0%) | [0.0%, 27.8%] | 0 | 0 | 0 | 0 | 0 | 0 |
| browser_batch_zero_delay|warm|a=5|delay=0|deb=60 | 0/10 (0.0%) | [0.0%, 27.8%] | 0 | 0 | 0 | 0 | 0 | 0 |
| browser_batch_default_120|warm|a=5|delay=0|deb=60 | 10/10 (100.0%) | [72.3%, 100.0%] | 727.41 | 748.89 | 604.62 | 3.74 | 95.65 | 0 |
| browser_batch_zero_delay|warm|a=5|delay=0|deb=0 | 10/10 (100.0%) | [72.3%, 100.0%] | 111.68 | 122.56 | 0 | 2.33 | 88.59 | 0 |
| browser_batch_zero_delay|warm|a=5|delay=700|deb=0 | 0/10 (0.0%) | [0.0%, 27.8%] | 0 | 0 | 0 | 0 | 0 | 0 |

## Stage 1 Functional Checks
- CRM 3-field -> Verifier -> Canvas Artifact: PASS
- F01 Row Swap Stop (0 wrong writes): PASS (target_missing)
- Background Focus Transitions: 0 (frontmostUnchanged=true)
