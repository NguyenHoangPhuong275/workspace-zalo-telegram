use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMemoryEntry {
    pub pid: u32,
    pub parent_pid: u32,
    pub name: String,
    pub private_bytes: u64,
    pub working_set_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStats {
    pub main_pid: u32,
    pub process_count: usize,
    pub total_private_bytes: u64,
    pub total_working_set_bytes: u64,
    pub total_private_mb: f64,
    pub total_working_set_mb: f64,
    pub processes: Vec<ProcessMemoryEntry>,
    pub diagnostics: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessSnapshotRecord {
    pub pid: u32,
    pub parent_pid: u32,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TimedProcessRecord {
    pub pid: u32,
    pub parent_pid: u32,
    pub name: String,
    pub creation_time: Option<u64>,
}

pub fn bytes_to_mb(bytes: u64) -> f64 {
    bytes as f64 / (1024.0 * 1024.0)
}

pub fn collect_descendant_pids(
    root_pid: u32,
    all_processes: &[ProcessSnapshotRecord],
) -> Vec<ProcessSnapshotRecord> {
    let mut by_pid: HashMap<u32, &ProcessSnapshotRecord> = HashMap::new();
    let mut children_map: HashMap<u32, Vec<u32>> = HashMap::new();

    for rec in all_processes {
        by_pid.insert(rec.pid, rec);
        if rec.pid != rec.parent_pid {
            children_map.entry(rec.parent_pid).or_default().push(rec.pid);
        }
    }

    let mut visited: HashSet<u32> = HashSet::new();
    let mut queue: VecDeque<u32> = VecDeque::new();
    let mut result: Vec<ProcessSnapshotRecord> = Vec::new();

    visited.insert(root_pid);
    queue.push_back(root_pid);

    while let Some(pid) = queue.pop_front() {
        if let Some(rec) = by_pid.get(&pid) {
            result.push((*rec).clone());
        } else if pid == root_pid {
            result.push(ProcessSnapshotRecord {
                pid: root_pid,
                parent_pid: 0,
                name: String::from("self"),
            });
        }

        if let Some(children) = children_map.get(&pid) {
            for &child_pid in children {
                if visited.insert(child_pid) {
                    queue.push_back(child_pid);
                }
            }
        }
    }

    result
}

fn is_valid_descendant_creation_time(
    root_ct: Option<u64>,
    parent_ct: Option<u64>,
    child_ct: Option<u64>,
) -> bool {
    if let (Some(p_ct), Some(c_ct)) = (parent_ct, child_ct) {
        if c_ct < p_ct {
            return false;
        }
    }
    if let (Some(r_ct), Some(c_ct)) = (root_ct, child_ct) {
        if c_ct < r_ct {
            return false;
        }
    }
    true
}

pub fn collect_descendant_pids_checked(
    root_pid: u32,
    all_processes: &[TimedProcessRecord],
) -> Vec<TimedProcessRecord> {
    let mut by_pid: HashMap<u32, &TimedProcessRecord> = HashMap::new();
    let mut children_map: HashMap<u32, Vec<u32>> = HashMap::new();

    for rec in all_processes {
        by_pid.insert(rec.pid, rec);
        if rec.pid != rec.parent_pid {
            children_map.entry(rec.parent_pid).or_default().push(rec.pid);
        }
    }

    let root_ct = by_pid.get(&root_pid).and_then(|rec| rec.creation_time);
    let mut visited: HashSet<u32> = HashSet::new();
    let mut queue: VecDeque<(u32, Option<u64>)> = VecDeque::new();
    let mut result: Vec<TimedProcessRecord> = Vec::new();

    visited.insert(root_pid);
    queue.push_back((root_pid, root_ct));

    while let Some((pid, parent_ct)) = queue.pop_front() {
        if let Some(rec) = by_pid.get(&pid) {
            result.push((*rec).clone());
        } else if pid == root_pid {
            result.push(TimedProcessRecord {
                pid: root_pid,
                parent_pid: 0,
                name: String::from("self"),
                creation_time: None,
            });
        }

        if let Some(children) = children_map.get(&pid) {
            for &child_pid in children {
                let Some(child_rec) = by_pid.get(&child_pid) else {
                    continue;
                };
                if !is_valid_descendant_creation_time(root_ct, parent_ct, child_rec.creation_time)
                {
                    continue;
                }
                if visited.insert(child_pid) {
                    queue.push_back((child_pid, child_rec.creation_time));
                }
            }
        }
    }

    result
}

#[cfg(windows)]
pub fn collect_process_tree_memory(root_pid: u32) -> RuntimeStats {
    use std::mem::{size_of, zeroed};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, FILETIME, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let mut diagnostics: Vec<String> = Vec::new();
    let mut snapshot_records: Vec<ProcessSnapshotRecord> = Vec::new();

    unsafe {
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snapshot == INVALID_HANDLE_VALUE || snapshot.is_null() {
            diagnostics.push(format!(
                "CreateToolhelp32Snapshot failed: Win32 error {}",
                GetLastError()
            ));
        } else {
            let mut entry: PROCESSENTRY32W = zeroed();
            entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;

            if Process32FirstW(snapshot, &mut entry) != 0 {
                loop {
                    let name_len = entry
                        .szExeFile
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.szExeFile.len());
                    let name = String::from_utf16_lossy(&entry.szExeFile[..name_len]);
                    snapshot_records.push(ProcessSnapshotRecord {
                        pid: entry.th32ProcessID,
                        parent_pid: entry.th32ParentProcessID,
                        name,
                    });

                    if Process32NextW(snapshot, &mut entry) == 0 {
                        break;
                    }
                }
            } else {
                diagnostics.push(format!(
                    "Process32FirstW failed: Win32 error {}",
                    GetLastError()
                ));
            }

            CloseHandle(snapshot);
        }
    }

    let mut by_pid: HashMap<u32, &ProcessSnapshotRecord> = HashMap::new();
    let mut children_map: HashMap<u32, Vec<u32>> = HashMap::new();
    for rec in &snapshot_records {
        by_pid.insert(rec.pid, rec);
        if rec.pid != rec.parent_pid {
            children_map.entry(rec.parent_pid).or_default().push(rec.pid);
        }
    }

    unsafe fn query_creation_time(
        handle: HANDLE,
        pid: u32,
        name: &str,
        diagnostics: &mut Vec<String>,
    ) -> Option<u64> {
        let mut creation: FILETIME = zeroed();
        let mut exit: FILETIME = zeroed();
        let mut kernel: FILETIME = zeroed();
        let mut user: FILETIME = zeroed();
        if GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) == 0 {
            diagnostics.push(format!(
                "GetProcessTimes failed for pid {} ({}): Win32 error {}",
                pid,
                name,
                GetLastError()
            ));
            None
        } else {
            Some(((creation.dwHighDateTime as u64) << 32) | (creation.dwLowDateTime as u64))
        }
    }

    unsafe fn query_memory_counters(
        handle: HANDLE,
        pid: u32,
        name: &str,
        diagnostics: &mut Vec<String>,
    ) -> Option<(u64, u64)> {
        let mut pmc: PROCESS_MEMORY_COUNTERS_EX = zeroed();
        pmc.cb = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
        let ok = K32GetProcessMemoryInfo(
            handle,
            &mut pmc as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS,
            size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
        );
        if ok == 0 {
            diagnostics.push(format!(
                "K32GetProcessMemoryInfo failed for pid {} ({}): Win32 error {}",
                pid,
                name,
                GetLastError()
            ));
            None
        } else {
            Some((pmc.PrivateUsage as u64, pmc.WorkingSetSize as u64))
        }
    }

    let mut processes: Vec<ProcessMemoryEntry> = Vec::new();
    let mut total_private_bytes: u64 = 0;
    let mut total_working_set_bytes: u64 = 0;

    let mut visited: HashSet<u32> = HashSet::new();
    let mut queue: VecDeque<(u32, Option<u64>)> = VecDeque::new();

    let root_meta = by_pid.get(&root_pid).copied();
    let root_name = root_meta
        .map(|r| r.name.as_str())
        .unwrap_or("self");
    let root_parent_pid = root_meta.map(|r| r.parent_pid).unwrap_or(0);

    let root_ct = unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, root_pid);
        if handle.is_null() {
            diagnostics.push(format!(
                "OpenProcess failed for pid {} ({}): Win32 error {}",
                root_pid,
                root_name,
                GetLastError()
            ));
            None
        } else {
            let ct = query_creation_time(handle, root_pid, root_name, &mut diagnostics);
            if let Some((private_bytes, working_set_bytes)) =
                query_memory_counters(handle, root_pid, root_name, &mut diagnostics)
            {
                total_private_bytes = total_private_bytes.saturating_add(private_bytes);
                total_working_set_bytes = total_working_set_bytes.saturating_add(working_set_bytes);
                processes.push(ProcessMemoryEntry {
                    pid: root_pid,
                    parent_pid: root_parent_pid,
                    name: root_name.to_string(),
                    private_bytes,
                    working_set_bytes,
                });
            }
            CloseHandle(handle);
            ct
        }
    };

    visited.insert(root_pid);
    queue.push_back((root_pid, root_ct));

    while let Some((pid, parent_ct)) = queue.pop_front() {
        let Some(children) = children_map.get(&pid) else {
            continue;
        };

        for &child_pid in children {
            if visited.contains(&child_pid) {
                continue;
            }
            let Some(rec) = by_pid.get(&child_pid) else {
                continue;
            };

            unsafe {
                let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, rec.pid);
                if handle.is_null() {
                    diagnostics.push(format!(
                        "OpenProcess failed for pid {} ({}): Win32 error {}",
                        rec.pid,
                        rec.name,
                        GetLastError()
                    ));
                    continue;
                }

                let child_ct = query_creation_time(handle, rec.pid, &rec.name, &mut diagnostics);
                if !is_valid_descendant_creation_time(root_ct, parent_ct, child_ct) {
                    CloseHandle(handle);
                    continue;
                }

                if let Some((private_bytes, working_set_bytes)) =
                    query_memory_counters(handle, rec.pid, &rec.name, &mut diagnostics)
                {
                    total_private_bytes = total_private_bytes.saturating_add(private_bytes);
                    total_working_set_bytes =
                        total_working_set_bytes.saturating_add(working_set_bytes);
                    processes.push(ProcessMemoryEntry {
                        pid: rec.pid,
                        parent_pid: rec.parent_pid,
                        name: rec.name.clone(),
                        private_bytes,
                        working_set_bytes,
                    });
                }

                CloseHandle(handle);

                if visited.insert(child_pid) {
                    queue.push_back((child_pid, child_ct));
                }
            }
        }
    }

    RuntimeStats {
        main_pid: root_pid,
        process_count: processes.len(),
        total_private_bytes,
        total_working_set_bytes,
        total_private_mb: bytes_to_mb(total_private_bytes),
        total_working_set_mb: bytes_to_mb(total_working_set_bytes),
        processes,
        diagnostics,
    }
}

#[cfg(not(windows))]
pub fn collect_process_tree_memory(root_pid: u32) -> RuntimeStats {
    RuntimeStats {
        main_pid: root_pid,
        process_count: 0,
        total_private_bytes: 0,
        total_working_set_bytes: 0,
        total_private_mb: 0.0,
        total_working_set_mb: 0.0,
        processes: Vec::new(),
        diagnostics: vec!["Process tree memory collection is only implemented on Windows".into()],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bfs_collects_multi_level_descendants_and_handles_cycles() {
        let records = vec![
            ProcessSnapshotRecord {
                pid: 100,
                parent_pid: 1,
                name: "main.exe".into(),
            },
            ProcessSnapshotRecord {
                pid: 200,
                parent_pid: 100,
                name: "msedgewebview2.exe".into(),
            },
            ProcessSnapshotRecord {
                pid: 201,
                parent_pid: 100,
                name: "msedgewebview2.exe".into(),
            },
            ProcessSnapshotRecord {
                pid: 300,
                parent_pid: 200,
                name: "msedgewebview2.exe".into(),
            },
            ProcessSnapshotRecord {
                pid: 999,
                parent_pid: 50,
                name: "unrelated.exe".into(),
            },
        ];

        let tree = collect_descendant_pids(100, &records);
        let pids: Vec<u32> = tree.into_iter().map(|r| r.pid).collect();
        assert_eq!(pids, vec![100, 200, 201, 300]);

        // Cycle resilience check
        let cyclic = vec![
            ProcessSnapshotRecord {
                pid: 10,
                parent_pid: 20,
                name: "a.exe".into(),
            },
            ProcessSnapshotRecord {
                pid: 20,
                parent_pid: 10,
                name: "b.exe".into(),
            },
        ];
        let cyclic_tree = collect_descendant_pids(10, &cyclic);
        assert_eq!(cyclic_tree.len(), 2);
    }

    #[test]
    fn checked_bfs_rejects_pid_reuse_and_its_subtree() {
        let records = vec![
            TimedProcessRecord {
                pid: 100,
                parent_pid: 1,
                name: "main.exe".into(),
                creation_time: Some(1000),
            },
            TimedProcessRecord {
                pid: 200,
                parent_pid: 100,
                name: "msedgewebview2.exe".into(),
                creation_time: Some(1010),
            },
            TimedProcessRecord {
                pid: 300,
                parent_pid: 200,
                name: "msedgewebview2.exe".into(),
                creation_time: Some(1020),
            },
            // Older unrelated process whose exited parent happened to hold PID 200 before reuse
            TimedProcessRecord {
                pid: 400,
                parent_pid: 200,
                name: "old_unrelated.exe".into(),
                creation_time: Some(500),
            },
            // Child of the older unrelated process (must also be excluded)
            TimedProcessRecord {
                pid: 401,
                parent_pid: 400,
                name: "old_unrelated_child.exe".into(),
                creation_time: Some(1500),
            },
            // Process newer than root (1005 >= 1000) but older than immediate parent (1005 < 1010)
            TimedProcessRecord {
                pid: 500,
                parent_pid: 200,
                name: "older_than_parent.exe".into(),
                creation_time: Some(1005),
            },
        ];

        let tree = collect_descendant_pids_checked(100, &records);
        let pids: Vec<u32> = tree.into_iter().map(|r| r.pid).collect();
        assert_eq!(pids, vec![100, 200, 300]);
    }

    #[test]
    fn checked_bfs_allows_equal_creation_time_and_handles_cycles() {
        let records = vec![
            TimedProcessRecord {
                pid: 10,
                parent_pid: 1,
                name: "root.exe".into(),
                creation_time: Some(2000),
            },
            TimedProcessRecord {
                pid: 20,
                parent_pid: 10,
                name: "child_same_tick.exe".into(),
                creation_time: Some(2000),
            },
            TimedProcessRecord {
                pid: 30,
                parent_pid: 20,
                name: "grandchild_later.exe".into(),
                creation_time: Some(2005),
            },
        ];
        let tree = collect_descendant_pids_checked(10, &records);
        let pids: Vec<u32> = tree.into_iter().map(|r| r.pid).collect();
        assert_eq!(pids, vec![10, 20, 30]);

        let cyclic = vec![
            TimedProcessRecord {
                pid: 10,
                parent_pid: 20,
                name: "a.exe".into(),
                creation_time: Some(2000),
            },
            TimedProcessRecord {
                pid: 20,
                parent_pid: 10,
                name: "b.exe".into(),
                creation_time: Some(2000),
            },
        ];
        let cyclic_tree = collect_descendant_pids_checked(10, &cyclic);
        assert_eq!(cyclic_tree.len(), 2);
    }

    #[cfg(windows)]
    #[test]
    fn collects_live_windows_memory_for_current_process() {
        let current_pid = std::process::id();
        let stats = collect_process_tree_memory(current_pid);

        assert_eq!(stats.main_pid, current_pid);
        assert!(stats.process_count >= 1);
        assert!(stats.total_private_bytes > 0);
        assert!(stats.total_working_set_bytes > 0);
        assert!(stats.total_private_mb > 0.0);
        assert!(stats.total_working_set_mb > 0.0);
        assert!(stats.processes.iter().any(|p| p.pid == current_pid));
    }
}
