// Schema contract reviewed 2026-12-07: 040/090/110 source-admission and owner/active-project fences
// preserve the existing table columns and RPC argument/return signatures below.
// Candidate SQL is rehearsed locally; this is not generated-from-production parity.
// Policy-only manifest initPlan follow-up changes no table fields or RPC signatures.
// The 20261211160000 retention recheck adds only a private nanoflow_internal helper.
// The public schema and RPC signatures below are unchanged.
export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.1"
  }
  graphql_public: {
    Tables: {
      [_ in never]: never
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      graphql: {
        Args: {
          extensions?: Json
          operationName?: string
          query?: string
          variables?: Json
        }
        Returns: Json
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
  public: {
    Tables: {
      app_config: {
        Row: {
          created_at: string | null
          description: string | null
          key: string
          updated_at: string | null
          value: Json
        }
        Insert: {
          created_at?: string | null
          description?: string | null
          key: string
          updated_at?: string | null
          value: Json
        }
        Update: {
          created_at?: string | null
          description?: string | null
          key?: string
          updated_at?: string | null
          value?: Json
        }
        Relationships: []
      }
      attachment_cleanup_recovery_events: {
        Row: {
          bucket: string
          expected_updated_at: string
          object_path: string
          owner_id: string
          previous_attempt_count: number
          previous_error: string | null
          project_id: string
          reason: string
          recovered_at: string
          recovery_id: string
          result_payload: Json
          task_id: string
        }
        Insert: {
          bucket: string
          expected_updated_at: string
          object_path: string
          owner_id: string
          previous_attempt_count: number
          previous_error?: string | null
          project_id: string
          reason: string
          recovered_at?: string
          recovery_id: string
          result_payload: Json
          task_id: string
        }
        Update: {
          bucket?: string
          expected_updated_at?: string
          object_path?: string
          owner_id?: string
          previous_attempt_count?: number
          previous_error?: string | null
          project_id?: string
          reason?: string
          recovered_at?: string
          recovery_id?: string
          result_payload?: Json
          task_id?: string
        }
        Relationships: []
      }
      attachment_cleanup_jobs: {
        Row: {
          attempt_count: number
          bucket: string
          claim_token: string | null
          created_at: string
          last_error: string | null
          locked_until: string | null
          next_attempt_at: string
          object_path: string
          owner_id: string
          project_id: string
          task_id: string
          updated_at: string
        }
        Insert: {
          attempt_count?: number
          bucket?: string
          claim_token?: string | null
          created_at?: string
          last_error?: string | null
          locked_until?: string | null
          next_attempt_at?: string
          object_path: string
          owner_id: string
          project_id: string
          task_id: string
          updated_at?: string
        }
        Update: {
          attempt_count?: number
          bucket?: string
          claim_token?: string | null
          created_at?: string
          last_error?: string | null
          locked_until?: string | null
          next_attempt_at?: string
          object_path?: string
          owner_id?: string
          project_id?: string
          task_id?: string
          updated_at?: string
        }
        Relationships: []
      }
      attachment_object_retirements: {
        Row: {
          bucket: string
          object_path: string
          operation_id: string
          owner_id: string
          project_id: string
          reason: string
          retired_at: string
          task_id: string
        }
        Insert: {
          bucket?: string
          object_path: string
          operation_id: string
          owner_id: string
          project_id: string
          reason: string
          retired_at?: string
          task_id: string
        }
        Update: {
          bucket?: string
          object_path?: string
          operation_id?: string
          owner_id?: string
          project_id?: string
          reason?: string
          retired_at?: string
          task_id?: string
        }
        Relationships: []
      }
      attachment_restore_runs: {
        Row: {
          owner_id: string
          restore_run_id: string
          payload_digest: string
          state: string
          created_at: string
          updated_at: string
          released_at: string | null
          released_by: string | null
          released_reason: string | null
        }
        Insert: {
          owner_id: string
          restore_run_id: string
          payload_digest: string
          state?: string
          created_at?: string
          updated_at?: string
          released_at?: string | null
          released_by?: string | null
          released_reason?: string | null
        }
        Update: {
          owner_id?: string
          restore_run_id?: string
          payload_digest?: string
          state?: string
          created_at?: string
          updated_at?: string
          released_at?: string | null
          released_by?: string | null
          released_reason?: string | null
        }
        Relationships: []
      }
      attachment_object_restore_holds: {
        Row: {
          owner_id: string
          restore_run_id: string
          object_path: string
          project_id: string
          task_id: string
          bucket: string
          held_at: string
        }
        Insert: {
          owner_id: string
          restore_run_id: string
          object_path: string
          project_id: string
          task_id: string
          bucket?: string
          held_at?: string
        }
        Update: {
          owner_id?: string
          restore_run_id?: string
          object_path?: string
          project_id?: string
          task_id?: string
          bucket?: string
          held_at?: string
        }
        Relationships: [{
          foreignKeyName: "attachment_object_restore_holds_owner_id_restore_run_id_fkey"
          columns: ["owner_id", "restore_run_id"]
          isOneToOne: false
          referencedRelation: "attachment_restore_runs"
          referencedColumns: ["owner_id", "restore_run_id"]
        }]
      }
      attachment_scans: {
        Row: {
          created_at: string | null
          engine_version: string | null
          error_message: string | null
          file_hash: string | null
          file_id: string
          id: string
          next_rescan_at: string | null
          rescan_started_at: string | null
          rescan_token: string | null
          scanned_at: string | null
          scanner: string
          signature_version: string | null
          status: string
          threat_description: string | null
          threat_name: string | null
          updated_at: string | null
          user_id: string
        }
        Insert: {
          created_at?: string | null
          engine_version?: string | null
          error_message?: string | null
          file_hash?: string | null
          file_id: string
          id?: string
          next_rescan_at?: string | null
          rescan_started_at?: string | null
          rescan_token?: string | null
          scanned_at?: string | null
          scanner?: string
          signature_version?: string | null
          status?: string
          threat_description?: string | null
          threat_name?: string | null
          updated_at?: string | null
          user_id: string
        }
        Update: {
          created_at?: string | null
          engine_version?: string | null
          error_message?: string | null
          file_hash?: string | null
          file_id?: string
          id?: string
          next_rescan_at?: string | null
          rescan_started_at?: string | null
          rescan_token?: string | null
          scanned_at?: string | null
          scanner?: string
          signature_version?: string | null
          status?: string
          threat_description?: string | null
          threat_name?: string | null
          updated_at?: string | null
          user_id?: string
        }
        Relationships: []
      }
      black_box_entries: {
        Row: {
          completed_at: string | null
          content: string
          created_at: string | null
          date: string
          deleted_at: string | null
          focus_meta: Json | null
          id: string
          is_archived: boolean
          is_completed: boolean
          is_read: boolean
          project_id: string | null
          snooze_count: number
          snooze_until: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          completed_at?: string | null
          content: string
          created_at?: string | null
          date?: string
          deleted_at?: string | null
          focus_meta?: Json | null
          id: string
          is_archived?: boolean
          is_completed?: boolean
          is_read?: boolean
          project_id?: string | null
          snooze_count?: number
          snooze_until?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          completed_at?: string | null
          content?: string
          created_at?: string | null
          date?: string
          deleted_at?: string | null
          focus_meta?: Json | null
          id?: string
          is_archived?: boolean
          is_completed?: boolean
          is_read?: boolean
          project_id?: string | null
          snooze_count?: number
          snooze_until?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "black_box_entries_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "project_structure_audit"
            referencedColumns: ["project_id"]
          },
          {
            foreignKeyName: "black_box_entries_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      circuit_breaker_logs: {
        Row: {
          blocked: boolean
          created_at: string
          details: Json | null
          id: string
          operation: string
          reason: string | null
          user_id: string
        }
        Insert: {
          blocked?: boolean
          created_at?: string
          details?: Json | null
          id?: string
          operation: string
          reason?: string | null
          user_id: string
        }
        Update: {
          blocked?: boolean
          created_at?: string
          details?: Json | null
          id?: string
          operation?: string
          reason?: string | null
          user_id?: string
        }
        Relationships: []
      }
      cleanup_logs: {
        Row: {
          created_at: string | null
          details: Json | null
          id: string
          type: string
        }
        Insert: {
          created_at?: string | null
          details?: Json | null
          id?: string
          type: string
        }
        Update: {
          created_at?: string | null
          details?: Json | null
          id?: string
          type?: string
        }
        Relationships: []
      }
      connection_identity_owner_floors: {
        Row: {
          activated_at: string | null
          floor: number
          owner_id: string
          updated_at: string
        }
        Insert: {
          activated_at?: string | null
          floor?: number
          owner_id: string
          updated_at?: string
        }
        Update: {
          activated_at?: string | null
          floor?: number
          owner_id?: string
          updated_at?: string
        }
        Relationships: []
      }
      connection_identity_rollout: {
        Row: {
          mode: string
          owner_id: string
          reason: string | null
          updated_at: string
          updated_by: string
        }
        Insert: {
          mode?: string
          owner_id: string
          reason?: string | null
          updated_at?: string
          updated_by?: string
        }
        Update: {
          mode?: string
          owner_id?: string
          reason?: string | null
          updated_at?: string
          updated_by?: string
        }
        Relationships: []
      }
      connection_tombstones: {
        Row: {
          connection_id: string
          deleted_at: string
          deleted_by: string | null
          project_id: string
          source_id: string | null
          target_id: string | null
        }
        Insert: {
          connection_id: string
          deleted_at?: string
          deleted_by?: string | null
          project_id: string
          source_id?: string | null
          target_id?: string | null
        }
        Update: {
          connection_id?: string
          deleted_at?: string
          deleted_by?: string | null
          project_id?: string
          source_id?: string | null
          target_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "connection_tombstones_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "project_structure_audit"
            referencedColumns: ["project_id"]
          },
          {
            foreignKeyName: "connection_tombstones_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      connections: {
        Row: {
          created_at: string | null
          deleted_at: string | null
          description: string | null
          identity_version: number
          relation_kind: 'dependency' | 'reference' | null
          id: string
          project_id: string
          source_id: string
          target_id: string
          title: string | null
          updated_at: string | null
        }
        Insert: {
          created_at?: string | null
          deleted_at?: string | null
          description?: string | null
          identity_version?: number
          relation_kind?: 'dependency' | 'reference' | null
          id: string
          project_id: string
          source_id: string
          target_id: string
          title?: string | null
          updated_at?: string | null
        }
        Update: {
          created_at?: string | null
          deleted_at?: string | null
          description?: string | null
          identity_version?: number
          relation_kind?: 'dependency' | 'reference' | null
          id?: string
          project_id?: string
          source_id?: string
          target_id?: string
          title?: string | null
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "connections_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "project_structure_audit"
            referencedColumns: ["project_id"]
          },
          {
            foreignKeyName: "connections_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "connections_source_project_fkey"
            columns: ["source_id", "project_id"]
            isOneToOne: false
            referencedRelation: "active_tasks"
            referencedColumns: ["id", "project_id"]
          },
          {
            foreignKeyName: "connections_source_project_fkey"
            columns: ["source_id", "project_id"]
            isOneToOne: false
            referencedRelation: "stage_null_recovery_diagnostics"
            referencedColumns: ["task_id", "project_id"]
          },
          {
            foreignKeyName: "connections_source_project_fkey"
            columns: ["source_id", "project_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id", "project_id"]
          },
          {
            foreignKeyName: "connections_target_project_fkey"
            columns: ["target_id", "project_id"]
            isOneToOne: false
            referencedRelation: "active_tasks"
            referencedColumns: ["id", "project_id"]
          },
          {
            foreignKeyName: "connections_target_project_fkey"
            columns: ["target_id", "project_id"]
            isOneToOne: false
            referencedRelation: "stage_null_recovery_diagnostics"
            referencedColumns: ["task_id", "project_id"]
          },
          {
            foreignKeyName: "connections_target_project_fkey"
            columns: ["target_id", "project_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id", "project_id"]
          },
        ]
      }
      data_safety_flag_audit: {
        Row: {
          changed_at: string
          changed_by: string | null
          flag_key: string
          id: number
          new_value: string
          old_value: string | null
        }
        Insert: {
          changed_at?: string
          changed_by?: string | null
          flag_key: string
          id?: never
          new_value: string
          old_value?: string | null
        }
        Update: {
          changed_at?: string
          changed_by?: string | null
          flag_key?: string
          id?: never
          new_value?: string
          old_value?: string | null
        }
        Relationships: []
      }
      data_safety_flags: {
        Row: {
          key: string
          updated_at: string
          updated_by: string | null
          value: string
        }
        Insert: {
          key: string
          updated_at?: string
          updated_by?: string | null
          value: string
        }
        Update: {
          key?: string
          updated_at?: string
          updated_by?: string | null
          value?: string
        }
        Relationships: []
      }
      external_source_links: {
        Row: {
          created_at: string
          deleted_at: string | null
          hpath: string | null
          id: string
          label: string | null
          operation_id: string | null
          role: string | null
          sort_order: number
          source_type: string
          target_id: string
          task_id: string
          updated_at: string
          uri: string
          user_id: string
        }
        Insert: {
          created_at?: string
          deleted_at?: string | null
          hpath?: string | null
          id: string
          label?: string | null
          operation_id?: string | null
          role?: string | null
          sort_order?: number
          source_type?: string
          target_id: string
          task_id: string
          updated_at?: string
          uri: string
          user_id: string
        }
        Update: {
          created_at?: string
          deleted_at?: string | null
          hpath?: string | null
          id?: string
          label?: string | null
          operation_id?: string | null
          role?: string | null
          sort_order?: number
          source_type?: string
          target_id?: string
          task_id?: string
          updated_at?: string
          uri?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "external_source_links_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "active_tasks"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "external_source_links_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "stage_null_recovery_diagnostics"
            referencedColumns: ["task_id"]
          },
          {
            foreignKeyName: "external_source_links_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
        ]
      }
      focus_sessions: {
        Row: {
          ended_at: string | null
          id: string
          session_state: Json
          started_at: string
          updated_at: string
          user_id: string
        }
        Insert: {
          ended_at?: string | null
          id: string
          session_state: Json
          started_at: string
          updated_at?: string
          user_id: string
        }
        Update: {
          ended_at?: string | null
          id?: string
          session_state?: Json
          started_at?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      projects: {
        Row: {
          created_date: string | null
          data: Json | null
          deleted_at: string | null
          description: string | null
          id: string
          migrated_to_v2: boolean | null
          owner_id: string
          title: string | null
          updated_at: string | null
          version: number | null
        }
        Insert: {
          created_date?: string | null
          data?: Json | null
          deleted_at?: string | null
          description?: string | null
          id: string
          migrated_to_v2?: boolean | null
          owner_id: string
          title?: string | null
          updated_at?: string | null
          version?: number | null
        }
        Update: {
          created_date?: string | null
          data?: Json | null
          deleted_at?: string | null
          description?: string | null
          id?: string
          migrated_to_v2?: boolean | null
          owner_id?: string
          title?: string | null
          updated_at?: string | null
          version?: number | null
        }
        Relationships: []
      }
      purge_rate_limits: {
        Row: {
          call_count: number | null
          user_id: string
          window_start: string | null
        }
        Insert: {
          call_count?: number | null
          user_id: string
          window_start?: string | null
        }
        Update: {
          call_count?: number | null
          user_id?: string
          window_start?: string | null
        }
        Relationships: []
      }
      quarantined_files: {
        Row: {
          expires_at: string | null
          id: string
          notes: string | null
          original_file_id: string
          quarantined_at: string | null
          quarantined_by: string | null
          restored: boolean | null
          restored_at: string | null
          storage_path: string
          threat_description: string | null
          threat_name: string
        }
        Insert: {
          expires_at?: string | null
          id?: string
          notes?: string | null
          original_file_id: string
          quarantined_at?: string | null
          quarantined_by?: string | null
          restored?: boolean | null
          restored_at?: string | null
          storage_path: string
          threat_description?: string | null
          threat_name: string
        }
        Update: {
          expires_at?: string | null
          id?: string
          notes?: string | null
          original_file_id?: string
          quarantined_at?: string | null
          quarantined_by?: string | null
          restored?: boolean | null
          restored_at?: string | null
          storage_path?: string
          threat_description?: string | null
          threat_name?: string
        }
        Relationships: []
      }
      routine_completion_events: {
        Row: {
          created_at: string
          date_key: string
          id: string
          routine_id: string
          user_id: string
        }
        Insert: {
          created_at?: string
          date_key: string
          id: string
          routine_id: string
          user_id: string
        }
        Update: {
          created_at?: string
          date_key?: string
          id?: string
          routine_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "routine_completion_events_routine_id_fkey"
            columns: ["routine_id"]
            isOneToOne: false
            referencedRelation: "routine_tasks"
            referencedColumns: ["id"]
          },
        ]
      }
      routine_completions: {
        Row: {
          count: number
          date_key: string
          id: string
          routine_id: string
          updated_at: string
          user_id: string
        }
        Insert: {
          count?: number
          date_key: string
          id: string
          routine_id: string
          updated_at?: string
          user_id: string
        }
        Update: {
          count?: number
          date_key?: string
          id?: string
          routine_id?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "routine_completions_routine_id_fkey"
            columns: ["routine_id"]
            isOneToOne: false
            referencedRelation: "routine_tasks"
            referencedColumns: ["id"]
          },
        ]
      }
      routine_tasks: {
        Row: {
          created_at: string
          id: string
          is_enabled: boolean
          max_times_per_day: number
          title: string
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          id: string
          is_enabled?: boolean
          max_times_per_day?: number
          title: string
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          is_enabled?: boolean
          max_times_per_day?: number
          title?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      sync_command_domain_apply_log: {
        Row: {
          attempt_count: number
          attempt_history: Json
          created_at: string
          entity_id: string
          entity_type: string
          operation_id: string
          result: Json | null
          status: string
          user_id: string
        }
        Insert: {
          attempt_count?: number
          attempt_history?: Json
          created_at?: string
          entity_id: string
          entity_type: string
          operation_id: string
          result?: Json | null
          status: string
          user_id: string
        }
        Update: {
          attempt_count?: number
          attempt_history?: Json
          created_at?: string
          entity_id?: string
          entity_type?: string
          operation_id?: string
          result?: Json | null
          status?: string
          user_id?: string
        }
        Relationships: []
      }
      sync_command_log: {
        Row: {
          base_updated_at: string | null
          base_version: number | null
          command: string
          command_digest: string | null
          dependency_operation_ids: Json
          device_id: string
          domain_retry_generation: number
          entity_id: string
          entity_type: string
          envelope: Json
          field_versions: Json
          installation_id: string
          intent: Json
          logical_clock_logical: number
          logical_clock_physical_ms: number
          normalized_result_patch: Json
          operation_id: string
          received_at: string
          status: string
          tombstone_rejection: Json | null
          user_id: string
        }
        Insert: {
          base_updated_at?: string | null
          base_version?: number | null
          command: string
          command_digest?: string | null
          dependency_operation_ids?: Json
          device_id: string
          domain_retry_generation?: number
          entity_id: string
          entity_type: string
          envelope: Json
          field_versions?: Json
          installation_id: string
          intent?: Json
          logical_clock_logical: number
          logical_clock_physical_ms: number
          normalized_result_patch?: Json
          operation_id: string
          received_at?: string
          status?: string
          tombstone_rejection?: Json | null
          user_id: string
        }
        Update: {
          base_updated_at?: string | null
          base_version?: number | null
          command?: string
          command_digest?: string | null
          dependency_operation_ids?: Json
          device_id?: string
          domain_retry_generation?: number
          entity_id?: string
          entity_type?: string
          envelope?: Json
          field_versions?: Json
          installation_id?: string
          intent?: Json
          logical_clock_logical?: number
          logical_clock_physical_ms?: number
          normalized_result_patch?: Json
          operation_id?: string
          received_at?: string
          status?: string
          tombstone_rejection?: Json | null
          user_id?: string
        }
        Relationships: []
      }
      sync_command_projection: {
        Row: {
          entity_id: string
          entity_type: string
          field_versions: Json
          fields: Json
          restore_version: Json | null
          tombstone: Json | null
          updated_at: string
          user_id: string
        }
        Insert: {
          entity_id: string
          entity_type: string
          field_versions?: Json
          fields?: Json
          restore_version?: Json | null
          tombstone?: Json | null
          updated_at?: string
          user_id: string
        }
        Update: {
          entity_id?: string
          entity_type?: string
          field_versions?: Json
          fields?: Json
          restore_version?: Json | null
          tombstone?: Json | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      sync_operation_log: {
        Row: {
          client_git_sha: string | null
          client_origin: string | null
          created_at: string
          deployment_epoch: number | null
          deployment_target: string | null
          entity_id: string
          entity_type: string
          operation_id: string
          payload_digest: string | null
          protocol_version: number | null
          reject_reason: string | null
          replay_identity_digest: string | null
          replay_payload_digest: string | null
          result_payload: Json | null
          status: string
          user_id: string
        }
        Insert: {
          client_git_sha?: string | null
          client_origin?: string | null
          created_at?: string
          deployment_epoch?: number | null
          deployment_target?: string | null
          entity_id: string
          entity_type: string
          operation_id: string
          payload_digest?: string | null
          protocol_version?: number | null
          reject_reason?: string | null
          replay_identity_digest?: string | null
          replay_payload_digest?: string | null
          result_payload?: Json | null
          status: string
          user_id: string
        }
        Update: {
          client_git_sha?: string | null
          client_origin?: string | null
          created_at?: string
          deployment_epoch?: number | null
          deployment_target?: string | null
          entity_id?: string
          entity_type?: string
          operation_id?: string
          payload_digest?: string | null
          protocol_version?: number | null
          reject_reason?: string | null
          replay_identity_digest?: string | null
          replay_payload_digest?: string | null
          result_payload?: Json | null
          status?: string
          user_id?: string
        }
        Relationships: []
      }
      sync_protocol_state: {
        Row: {
          capabilities: Json
          deployment_epoch: number
          min_protocol_version: number
          reason: string | null
          scope: string
          updated_at: string
        }
        Insert: {
          capabilities?: Json
          deployment_epoch?: number
          min_protocol_version?: number
          reason?: string | null
          scope: string
          updated_at?: string
        }
        Update: {
          capabilities?: Json
          deployment_epoch?: number
          min_protocol_version?: number
          reason?: string | null
          scope?: string
          updated_at?: string
        }
        Relationships: []
      }
      sync_trusted_client_deployments: {
        Row: {
          client_git_sha: string
          created_at: string
          deployment_epoch: number
          deployment_target: string | null
          retired_at: string | null
        }
        Insert: {
          client_git_sha: string
          created_at?: string
          deployment_epoch: number
          deployment_target?: string | null
          retired_at?: string | null
        }
        Update: {
          client_git_sha?: string
          created_at?: string
          deployment_epoch?: number
          deployment_target?: string | null
          retired_at?: string | null
        }
        Relationships: []
      }
      sync_write_quarantine: {
        Row: {
          client_git_sha: string | null
          client_origin: string | null
          created_at: string
          entity_id: string | null
          entity_type: string
          expires_at: string
          id: number
          operation_id: string
          payload: Json
          payload_digest: string
          reason: string
          review_decision: string | null
          reviewed_at: string | null
          reviewed_by: string | null
          user_id: string | null
        }
        Insert: {
          client_git_sha?: string | null
          client_origin?: string | null
          created_at?: string
          entity_id?: string | null
          entity_type: string
          expires_at?: string
          id?: never
          operation_id: string
          payload: Json
          payload_digest: string
          reason: string
          review_decision?: string | null
          reviewed_at?: string | null
          reviewed_by?: string | null
          user_id?: string | null
        }
        Update: {
          client_git_sha?: string | null
          client_origin?: string | null
          created_at?: string
          entity_id?: string | null
          entity_type?: string
          expires_at?: string
          id?: never
          operation_id?: string
          payload?: Json
          payload_digest?: string
          reason?: string
          review_decision?: string | null
          reviewed_at?: string | null
          reviewed_by?: string | null
          user_id?: string | null
        }
        Relationships: []
      }
      task_change_audit: {
        Row: {
          changed_at: string
          client_git_sha: string | null
          client_origin: string | null
          deployment_epoch: number | null
          id: number
          new_content: string | null
          new_deleted_at: string | null
          new_parent_id: string | null
          new_stage: number | null
          new_title: string | null
          new_updated_at: string | null
          old_content: string | null
          old_deleted_at: string | null
          old_parent_id: string | null
          old_record: Json
          old_stage: number | null
          old_title: string | null
          old_updated_at: string | null
          op: string
          operation_id: string | null
          origin_unverified: boolean
          owner_id: string | null
          payload_digest: string | null
          project_id: string | null
          suspicious: boolean
          suspicious_reason: string | null
          task_id: string
        }
        Insert: {
          changed_at?: string
          client_git_sha?: string | null
          client_origin?: string | null
          deployment_epoch?: number | null
          id?: never
          new_content?: string | null
          new_deleted_at?: string | null
          new_parent_id?: string | null
          new_stage?: number | null
          new_title?: string | null
          new_updated_at?: string | null
          old_content?: string | null
          old_deleted_at?: string | null
          old_parent_id?: string | null
          old_record: Json
          old_stage?: number | null
          old_title?: string | null
          old_updated_at?: string | null
          op: string
          operation_id?: string | null
          origin_unverified?: boolean
          owner_id?: string | null
          payload_digest?: string | null
          project_id?: string | null
          suspicious?: boolean
          suspicious_reason?: string | null
          task_id: string
        }
        Update: {
          changed_at?: string
          client_git_sha?: string | null
          client_origin?: string | null
          deployment_epoch?: number | null
          id?: never
          new_content?: string | null
          new_deleted_at?: string | null
          new_parent_id?: string | null
          new_stage?: number | null
          new_title?: string | null
          new_updated_at?: string | null
          old_content?: string | null
          old_deleted_at?: string | null
          old_parent_id?: string | null
          old_record?: Json
          old_stage?: number | null
          old_title?: string | null
          old_updated_at?: string | null
          op?: string
          operation_id?: string | null
          origin_unverified?: boolean
          owner_id?: string | null
          payload_digest?: string | null
          project_id?: string | null
          suspicious?: boolean
          suspicious_reason?: string | null
          task_id?: string
        }
        Relationships: []
      }
      task_change_audit_archive: {
        Row: {
          changed_at: string
          client_git_sha: string | null
          client_origin: string | null
          deployment_epoch: number | null
          id: number
          new_content: string | null
          new_deleted_at: string | null
          new_parent_id: string | null
          new_stage: number | null
          new_title: string | null
          new_updated_at: string | null
          old_content: string | null
          old_deleted_at: string | null
          old_parent_id: string | null
          old_record: Json
          old_stage: number | null
          old_title: string | null
          old_updated_at: string | null
          op: string
          operation_id: string | null
          origin_unverified: boolean
          owner_id: string | null
          payload_digest: string | null
          project_id: string | null
          suspicious: boolean
          suspicious_reason: string | null
          task_id: string
        }
        Insert: {
          changed_at?: string
          client_git_sha?: string | null
          client_origin?: string | null
          deployment_epoch?: number | null
          id?: never
          new_content?: string | null
          new_deleted_at?: string | null
          new_parent_id?: string | null
          new_stage?: number | null
          new_title?: string | null
          new_updated_at?: string | null
          old_content?: string | null
          old_deleted_at?: string | null
          old_parent_id?: string | null
          old_record: Json
          old_stage?: number | null
          old_title?: string | null
          old_updated_at?: string | null
          op: string
          operation_id?: string | null
          origin_unverified?: boolean
          owner_id?: string | null
          payload_digest?: string | null
          project_id?: string | null
          suspicious?: boolean
          suspicious_reason?: string | null
          task_id: string
        }
        Update: {
          changed_at?: string
          client_git_sha?: string | null
          client_origin?: string | null
          deployment_epoch?: number | null
          id?: never
          new_content?: string | null
          new_deleted_at?: string | null
          new_parent_id?: string | null
          new_stage?: number | null
          new_title?: string | null
          new_updated_at?: string | null
          old_content?: string | null
          old_deleted_at?: string | null
          old_parent_id?: string | null
          old_record?: Json
          old_stage?: number | null
          old_title?: string | null
          old_updated_at?: string | null
          op?: string
          operation_id?: string | null
          origin_unverified?: boolean
          owner_id?: string | null
          payload_digest?: string | null
          project_id?: string | null
          suspicious?: boolean
          suspicious_reason?: string | null
          task_id?: string
        }
        Relationships: []
      }
      project_members: {
        Row: {
          accepted_at: string | null
          id: string
          invited_at: string | null
          invited_by: string | null
          project_id: string
          role: string | null
          user_id: string
        }
        Insert: {
          accepted_at?: string | null
          id?: string
          invited_at?: string | null
          invited_by?: string | null
          project_id: string
          role?: string | null
          user_id: string
        }
        Update: {
          accepted_at?: string | null
          id?: string
          invited_at?: string | null
          invited_by?: string | null
          project_id?: string
          role?: string | null
          user_id?: string
        }
        Relationships: []
      }
      task_structure_lifecycle_claims: {
        Row: {
          claimed_at: string
          entity_id: string
          entity_type: string
          operation_id: string
          owner_id: string
          project_id: string
        }
        Insert: {
          claimed_at?: string
          entity_id: string
          entity_type: string
          operation_id: string
          owner_id: string
          project_id: string
        }
        Update: {
          claimed_at?: string
          entity_id?: string
          entity_type?: string
          operation_id?: string
          owner_id?: string
          project_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_structure_lifecycle_claims_operation_id_fkey"
            columns: ["operation_id"]
            isOneToOne: false
            referencedRelation: "task_structure_operation_manifests"
            referencedColumns: ["operation_id"]
          },
          {
            foreignKeyName: "task_structure_lifecycle_claims_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      task_structure_task_only_restore_receipts: {
        Row: {
          deleted_task_id: string
          expected_deleted_at: string
          manifest_digest: string
          operation_id: string
          owner_id: string
          project_id: string
          request_digest: string
          restore_operation_id: string
          restored_at: string
          restored_revision: number
        }
        Insert: {
          deleted_task_id: string
          expected_deleted_at: string
          manifest_digest: string
          operation_id: string
          owner_id: string
          project_id: string
          request_digest: string
          restore_operation_id: string
          restored_at?: string
          restored_revision: number
        }
        Update: {
          deleted_task_id?: string
          expected_deleted_at?: string
          manifest_digest?: string
          operation_id?: string
          owner_id?: string
          project_id?: string
          request_digest?: string
          restore_operation_id?: string
          restored_at?: string
          restored_revision?: number
        }
        Relationships: [
          {
            foreignKeyName: "task_structure_task_only_restore_receipts_operation_id_fkey"
            columns: ["operation_id"]
            isOneToOne: true
            referencedRelation: "task_structure_operation_manifests"
            referencedColumns: ["operation_id"]
          },
          {
            foreignKeyName: "task_structure_task_only_restore_receipts_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      task_structure_operation_manifests: {
        Row: {
          connection_count: number
          connection_manifest: Json
          created_at: string
          kind: string
          manifest_digest: string
          member_count: number
          operation_id: string
          owner_id: string
          project_id: string
          request_digest: string
          restore_operation_id: string | null
          restore_request_digest: string | null
          restored_at: string | null
          status: string
        }
        Insert: {
          connection_count?: number
          connection_manifest?: Json
          created_at?: string
          kind: string
          manifest_digest: string
          member_count: number
          operation_id: string
          owner_id: string
          project_id: string
          request_digest: string
          restore_operation_id?: string | null
          restore_request_digest?: string | null
          restored_at?: string | null
          status: string
        }
        Update: {
          connection_count?: number
          connection_manifest?: Json
          created_at?: string
          kind?: string
          manifest_digest?: string
          member_count?: number
          operation_id?: string
          owner_id?: string
          project_id?: string
          request_digest?: string
          restore_operation_id?: string | null
          restore_request_digest?: string | null
          restored_at?: string | null
          status?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_structure_operation_manifests_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      task_structure_operation_members: {
        Row: {
          operation_id: string
          post_deleted_at: string | null
          post_order: number | null
          post_parent_id: string | null
          post_parking_meta: Json | null
          post_rank: number | null
          post_short_id: string | null
          post_stage: number | null
          post_structure_revision: number
          post_x: number | null
          post_y: number | null
          pre_deleted_at: string | null
          pre_order: number | null
          pre_parent_id: string | null
          pre_parking_meta: Json | null
          pre_rank: number | null
          pre_short_id: string | null
          pre_stage: number | null
          pre_structure_revision: number
          pre_x: number | null
          pre_y: number | null
          task_id: string
        }
        Insert: {
          operation_id: string
          post_deleted_at?: string | null
          post_order?: number | null
          post_parent_id?: string | null
          post_parking_meta?: Json | null
          post_rank?: number | null
          post_short_id?: string | null
          post_stage?: number | null
          post_structure_revision: number
          post_x?: number | null
          post_y?: number | null
          pre_deleted_at?: string | null
          pre_order?: number | null
          pre_parent_id?: string | null
          pre_parking_meta?: Json | null
          pre_rank?: number | null
          pre_short_id?: string | null
          pre_stage?: number | null
          pre_structure_revision: number
          pre_x?: number | null
          pre_y?: number | null
          task_id: string
        }
        Update: {
          operation_id?: string
          post_deleted_at?: string | null
          post_order?: number | null
          post_parent_id?: string | null
          post_parking_meta?: Json | null
          post_rank?: number | null
          post_short_id?: string | null
          post_stage?: number | null
          post_structure_revision?: number
          post_x?: number | null
          post_y?: number | null
          pre_deleted_at?: string | null
          pre_order?: number | null
          pre_parent_id?: string | null
          pre_parking_meta?: Json | null
          pre_rank?: number | null
          pre_short_id?: string | null
          pre_stage?: number | null
          pre_structure_revision?: number
          pre_x?: number | null
          pre_y?: number | null
          task_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_structure_operation_members_operation_id_fkey"
            columns: ["operation_id"]
            isOneToOne: false
            referencedRelation: "task_structure_operation_manifests"
            referencedColumns: ["operation_id"]
          },
        ]
      }
      task_tombstones: {
        Row: {
          deleted_at: string
          deleted_by: string | null
          project_id: string
          task_id: string
        }
        Insert: {
          deleted_at?: string
          deleted_by?: string | null
          project_id: string
          task_id: string
        }
        Update: {
          deleted_at?: string
          deleted_by?: string | null
          project_id?: string
          task_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_tombstones_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "project_structure_audit"
            referencedColumns: ["project_id"]
          },
          {
            foreignKeyName: "task_tombstones_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      tasks: {
        Row: {
          attachments: Json | null
          attention_meta: Json | null
          cognitive_load: string | null
          completed_at: string | null
          content: string | null
          created_at: string
          deleted_at: string | null
          due_date: string | null
          expected_minutes: number | null
          id: string
          order: number | null
          parent_id: string | null
          parking_meta: Json | null
          priority: string | null
          project_id: string
          rank: number | null
          short_id: string | null
          stage: number | null
          status: string | null
          structure_revision: number
          tags: Json | null
          title: string
          updated_at: string | null
          wait_minutes: number | null
          x: number | null
          y: number | null
        }
        Insert: {
          attachments?: Json | null
          attention_meta?: Json | null
          cognitive_load?: string | null
          completed_at?: string | null
          content?: string | null
          created_at?: string
          deleted_at?: string | null
          due_date?: string | null
          expected_minutes?: number | null
          id: string
          order?: number | null
          parent_id?: string | null
          parking_meta?: Json | null
          priority?: string | null
          project_id: string
          rank?: number | null
          short_id?: string | null
          stage?: number | null
          status?: string | null
          structure_revision?: number
          tags?: Json | null
          title?: string
          updated_at?: string | null
          wait_minutes?: number | null
          x?: number | null
          y?: number | null
        }
        Update: {
          attachments?: Json | null
          attention_meta?: Json | null
          cognitive_load?: string | null
          completed_at?: string | null
          content?: string | null
          created_at?: string
          deleted_at?: string | null
          due_date?: string | null
          expected_minutes?: number | null
          id?: string
          order?: number | null
          parent_id?: string | null
          parking_meta?: Json | null
          priority?: string | null
          project_id?: string
          rank?: number | null
          short_id?: string | null
          stage?: number | null
          status?: string | null
          structure_revision?: number
          tags?: Json | null
          title?: string
          updated_at?: string | null
          wait_minutes?: number | null
          x?: number | null
          y?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "tasks_parent_project_fkey"
            columns: ["parent_id", "project_id"]
            isOneToOne: false
            referencedRelation: "active_tasks"
            referencedColumns: ["id", "project_id"]
          },
          {
            foreignKeyName: "tasks_parent_project_fkey"
            columns: ["parent_id", "project_id"]
            isOneToOne: false
            referencedRelation: "stage_null_recovery_diagnostics"
            referencedColumns: ["task_id", "project_id"]
          },
          {
            foreignKeyName: "tasks_parent_project_fkey"
            columns: ["parent_id", "project_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id", "project_id"]
          },
          {
            foreignKeyName: "tasks_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "project_structure_audit"
            referencedColumns: ["project_id"]
          },
          {
            foreignKeyName: "tasks_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      transcription_usage: {
        Row: {
          audio_seconds: number | null
          created_at: string | null
          date: string
          id: string
          user_id: string
        }
        Insert: {
          audio_seconds?: number | null
          created_at?: string | null
          date?: string
          id: string
          user_id: string
        }
        Update: {
          audio_seconds?: number | null
          created_at?: string | null
          date?: string
          id?: string
          user_id?: string
        }
        Relationships: []
      }
      user_preferences: {
        Row: {
          auto_resolve_conflicts: boolean | null
          color_mode: string | null
          created_at: string | null
          floating_window_pref: string | null
          focus_preferences: Json | null
          id: string
          last_backup_proof_at: string | null
          layout_direction: string | null
          local_backup_enabled: boolean | null
          local_backup_interval_ms: number | null
          theme: string | null
          updated_at: string | null
          user_id: string
        }
        Insert: {
          auto_resolve_conflicts?: boolean | null
          color_mode?: string | null
          created_at?: string | null
          floating_window_pref?: string | null
          focus_preferences?: Json | null
          id: string
          last_backup_proof_at?: string | null
          layout_direction?: string | null
          local_backup_enabled?: boolean | null
          local_backup_interval_ms?: number | null
          theme?: string | null
          updated_at?: string | null
          user_id: string
        }
        Update: {
          auto_resolve_conflicts?: boolean | null
          color_mode?: string | null
          created_at?: string | null
          floating_window_pref?: string | null
          focus_preferences?: Json | null
          id?: string
          last_backup_proof_at?: string | null
          layout_direction?: string | null
          local_backup_enabled?: boolean | null
          local_backup_interval_ms?: number | null
          theme?: string | null
          updated_at?: string | null
          user_id?: string
        }
        Relationships: []
      }
      widget_black_box_action_receipts: {
        Row: {
          action: string
          canonical_response: Json
          created_at: string
          device_id: string
          entry_id: string
          expires_at: string
          operation_id: string
          origin_binding_generation: number
          user_id: string
        }
        Insert: {
          action: string
          canonical_response: Json
          created_at?: string
          device_id: string
          entry_id: string
          expires_at?: string
          operation_id: string
          origin_binding_generation: number
          user_id: string
        }
        Update: {
          action?: string
          canonical_response?: Json
          created_at?: string
          device_id?: string
          entry_id?: string
          expires_at?: string
          operation_id?: string
          origin_binding_generation?: number
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "widget_black_box_action_receipts_device_id_fkey"
            columns: ["device_id"]
            isOneToOne: false
            referencedRelation: "widget_devices"
            referencedColumns: ["id"]
          },
        ]
      }
      widget_devices: {
        Row: {
          binding_generation: number
          capabilities: Json
          created_at: string
          expires_at: string
          id: string
          installation_id: string
          last_bound_user_hash: string
          last_seen_at: string
          platform: string
          push_token: string | null
          push_token_updated_at: string | null
          revoke_reason: string | null
          revoked_at: string | null
          secret_hash: string
          token_hash: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          binding_generation?: number
          capabilities?: Json
          created_at?: string
          expires_at: string
          id: string
          installation_id: string
          last_bound_user_hash: string
          last_seen_at?: string
          platform: string
          push_token?: string | null
          push_token_updated_at?: string | null
          revoke_reason?: string | null
          revoked_at?: string | null
          secret_hash: string
          token_hash?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          binding_generation?: number
          capabilities?: Json
          created_at?: string
          expires_at?: string
          id?: string
          installation_id?: string
          last_bound_user_hash?: string
          last_seen_at?: string
          platform?: string
          push_token?: string | null
          push_token_updated_at?: string | null
          revoke_reason?: string | null
          revoked_at?: string | null
          secret_hash?: string
          token_hash?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      widget_devices_legacy_retired: {
        Row: {
          binding_generation: number | null
          capabilities: Json | null
          created_at: string | null
          expires_at: string | null
          id: string
          installation_id: string | null
          last_bound_user_hash: string | null
          last_seen_at: string | null
          platform: string | null
          push_token: string | null
          push_token_updated_at: string | null
          retired_at: string
          retirement_reason: string | null
          revoke_reason: string | null
          revoked_at: string | null
          secret_hash: string | null
          token_hash: string | null
          updated_at: string | null
          user_id: string | null
        }
        Insert: {
          binding_generation?: number | null
          capabilities?: Json | null
          created_at?: string | null
          expires_at?: string | null
          id: string
          installation_id?: string | null
          last_bound_user_hash?: string | null
          last_seen_at?: string | null
          platform?: string | null
          push_token?: string | null
          push_token_updated_at?: string | null
          retired_at?: string
          retirement_reason?: string | null
          revoke_reason?: string | null
          revoked_at?: string | null
          secret_hash?: string | null
          token_hash?: string | null
          updated_at?: string | null
          user_id?: string | null
        }
        Update: {
          binding_generation?: number | null
          capabilities?: Json | null
          created_at?: string | null
          expires_at?: string | null
          id?: string
          installation_id?: string | null
          last_bound_user_hash?: string | null
          last_seen_at?: string | null
          platform?: string | null
          push_token?: string | null
          push_token_updated_at?: string | null
          retired_at?: string
          retirement_reason?: string | null
          revoke_reason?: string | null
          revoked_at?: string | null
          secret_hash?: string | null
          token_hash?: string | null
          updated_at?: string | null
          user_id?: string | null
        }
        Relationships: []
      }
      widget_focus_action_receipt_resolutions: {
        Row: {
          classification: string
          device_id: string
          evidence: Json
          evidence_digest: string
          operation_id: string
          reason: string
          resolution_version: number
          resolved_at: string
          resolved_response: Json
          resolver_version: number
        }
        Insert: {
          classification: string
          device_id: string
          evidence: Json
          evidence_digest: string
          operation_id: string
          reason: string
          resolution_version: number
          resolved_at: string
          resolved_response: Json
          resolver_version?: number
        }
        Update: {
          classification?: string
          device_id?: string
          evidence?: Json
          evidence_digest?: string
          operation_id?: string
          reason?: string
          resolution_version?: number
          resolved_at?: string
          resolved_response?: Json
          resolver_version?: number
        }
        Relationships: [
          {
            foreignKeyName: "widget_focus_action_receipt_resolut_device_id_operation_id_fkey"
            columns: ["device_id", "operation_id"]
            isOneToOne: false
            referencedRelation: "widget_focus_action_receipts"
            referencedColumns: ["device_id", "operation_id"]
          },
        ]
      }
      widget_focus_action_receipts: {
        Row: {
          action: string
          action_result: Json | null
          binding_generation: number
          canonical_response: Json
          created_at: string
          device_id: string
          expires_at: string
          failure_stage: string | null
          focus_session_id: string
          focus_updated_at: string | null
          next_session_state: Json | null
          operation_id: string
          payload_digest: string
          status: string
          task_id: string | null
          task_patch_base_updated_at: string | null
          task_patch_id: string | null
          task_patch_kind: string | null
          task_patch_updated_at: string | null
          task_patch_wait_minutes: number | null
          user_id: string
          wait_minutes: number | null
        }
        Insert: {
          action: string
          action_result?: Json | null
          binding_generation: number
          canonical_response: Json
          created_at?: string
          device_id: string
          expires_at?: string
          failure_stage?: string | null
          focus_session_id: string
          focus_updated_at?: string | null
          next_session_state?: Json | null
          operation_id: string
          payload_digest: string
          status?: string
          task_id?: string | null
          task_patch_base_updated_at?: string | null
          task_patch_id?: string | null
          task_patch_kind?: string | null
          task_patch_updated_at?: string | null
          task_patch_wait_minutes?: number | null
          user_id: string
          wait_minutes?: number | null
        }
        Update: {
          action?: string
          action_result?: Json | null
          binding_generation?: number
          canonical_response?: Json
          created_at?: string
          device_id?: string
          expires_at?: string
          failure_stage?: string | null
          focus_session_id?: string
          focus_updated_at?: string | null
          next_session_state?: Json | null
          operation_id?: string
          payload_digest?: string
          status?: string
          task_id?: string | null
          task_patch_base_updated_at?: string | null
          task_patch_id?: string | null
          task_patch_kind?: string | null
          task_patch_updated_at?: string | null
          task_patch_wait_minutes?: number | null
          user_id?: string
          wait_minutes?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "widget_focus_action_receipts_device_id_fkey"
            columns: ["device_id"]
            isOneToOne: false
            referencedRelation: "widget_devices"
            referencedColumns: ["id"]
          },
        ]
      }
      widget_instance_activation_receipts: {
        Row: {
          activation_id: string
          instance_id: string
        }
        Insert: {
          activation_id: string
          instance_id: string
        }
        Update: {
          activation_id?: string
          instance_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "widget_instance_activation_receipts_instance_id_fkey"
            columns: ["instance_id"]
            isOneToOne: false
            referencedRelation: "widget_instances"
            referencedColumns: ["id"]
          },
        ]
      }
      widget_instances: {
        Row: {
          activation_id: string | null
          binding_generation: number
          config_scope: string
          created_at: string
          device_id: string
          host_instance_id: string
          id: string
          installed_at: string
          last_seen_at: string
          platform: string
          privacy_mode: string
          size_bucket: string
          uninstalled_at: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          activation_id?: string | null
          binding_generation?: number
          config_scope?: string
          created_at?: string
          device_id: string
          host_instance_id: string
          id: string
          installed_at?: string
          last_seen_at?: string
          platform: string
          privacy_mode?: string
          size_bucket: string
          uninstalled_at?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          activation_id?: string | null
          binding_generation?: number
          config_scope?: string
          created_at?: string
          device_id?: string
          host_instance_id?: string
          id?: string
          installed_at?: string
          last_seen_at?: string
          platform?: string
          privacy_mode?: string
          size_bucket?: string
          uninstalled_at?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "widget_instances_device_id_fkey"
            columns: ["device_id"]
            isOneToOne: false
            referencedRelation: "widget_devices"
            referencedColumns: ["id"]
          },
        ]
      }
      widget_bootstrap_receipts: {
        Row: {
          bootstrap_nonce: string
          consumed_at: string
          device_id: string
          expires_at: string
          host_instance_id: string
          installation_id: string
          instance_id: string
          issued_at: string
          phase: string
          result: Json
          ticket_digest: string
          ticket_id: string
          user_id: string
        }
        Insert: {
          bootstrap_nonce: string
          consumed_at?: string
          device_id: string
          expires_at: string
          host_instance_id: string
          installation_id: string
          instance_id: string
          issued_at: string
          phase: string
          result: Json
          ticket_digest: string
          ticket_id: string
          user_id: string
        }
        Update: {
          bootstrap_nonce?: string
          consumed_at?: string
          device_id?: string
          expires_at?: string
          host_instance_id?: string
          installation_id?: string
          instance_id?: string
          issued_at?: string
          phase?: string
          result?: Json
          ticket_digest?: string
          ticket_id?: string
          user_id?: string
        }
        Relationships: []
      }
      widget_rotate_receipts: {
        Row: {
          binding_expires_at: string
          device_id: string
          expected_generation: number
          instance_id: string | null
          operation_id: string
          replaced_at: string
          request_digest: string
          resulting_generation: number
          token_hash: string
          user_id: string
        }
        Insert: {
          binding_expires_at: string
          device_id: string
          expected_generation: number
          instance_id?: string | null
          operation_id: string
          replaced_at?: string
          request_digest: string
          resulting_generation: number
          token_hash: string
          user_id: string
        }
        Update: {
          binding_expires_at?: string
          device_id?: string
          expected_generation?: number
          instance_id?: string | null
          operation_id?: string
          replaced_at?: string
          request_digest?: string
          resulting_generation?: number
          token_hash?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "widget_rotate_receipts_device_id_fkey"
            columns: ["device_id"]
            isOneToOne: false
            referencedRelation: "widget_devices"
            referencedColumns: ["id"]
          },
        ]
      }
      widget_instances_legacy_retired: {
        Row: {
          binding_generation: number | null
          config_scope: string | null
          created_at: string | null
          device_id: string | null
          host_instance_id: string | null
          id: string
          installed_at: string | null
          last_seen_at: string | null
          platform: string | null
          privacy_mode: string | null
          retired_at: string
          retirement_reason: string | null
          size_bucket: string | null
          uninstalled_at: string | null
          updated_at: string | null
          user_id: string | null
        }
        Insert: {
          binding_generation?: number | null
          config_scope?: string | null
          created_at?: string | null
          device_id?: string | null
          host_instance_id?: string | null
          id: string
          installed_at?: string | null
          last_seen_at?: string | null
          platform?: string | null
          privacy_mode?: string | null
          retired_at?: string
          retirement_reason?: string | null
          size_bucket?: string | null
          uninstalled_at?: string | null
          updated_at?: string | null
          user_id?: string | null
        }
        Update: {
          binding_generation?: number | null
          config_scope?: string | null
          created_at?: string | null
          device_id?: string | null
          host_instance_id?: string | null
          id?: string
          installed_at?: string | null
          last_seen_at?: string | null
          platform?: string | null
          privacy_mode?: string | null
          retired_at?: string
          retirement_reason?: string | null
          size_bucket?: string | null
          uninstalled_at?: string | null
          updated_at?: string | null
          user_id?: string | null
        }
        Relationships: []
      }
      widget_notify_events: {
        Row: {
          accepted_device_bindings: string[] | null
          created_at: string
          event_type: string
          last_status: string
          processed_at: string
          semantic_event_id: string | null
          source_table: string
          summary_cursor: string | null
          updated_at: string
          user_id: string | null
          webhook_id: string
        }
        Insert: {
          accepted_device_bindings?: string[] | null
          created_at?: string
          event_type: string
          last_status?: string
          processed_at?: string
          semantic_event_id?: string | null
          source_table: string
          summary_cursor?: string | null
          updated_at?: string
          user_id?: string | null
          webhook_id: string
        }
        Update: {
          accepted_device_bindings?: string[] | null
          created_at?: string
          event_type?: string
          last_status?: string
          processed_at?: string
          semantic_event_id?: string | null
          source_table?: string
          summary_cursor?: string | null
          updated_at?: string
          user_id?: string | null
          webhook_id?: string
        }
        Relationships: []
      }
      widget_notify_throttle: {
        Row: {
          created_at: string
          last_event_id: string | null
          last_notified_at: string
          last_summary_version: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          last_event_id?: string | null
          last_notified_at?: string
          last_summary_version?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          last_event_id?: string | null
          last_notified_at?: string
          last_summary_version?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      widget_request_rate_limits: {
        Row: {
          blocked_until: string | null
          call_count: number
          created_at: string
          last_decision: string
          scope_key: string
          scope_type: string
          updated_at: string
          window_start: string
        }
        Insert: {
          blocked_until?: string | null
          call_count?: number
          created_at?: string
          last_decision?: string
          scope_key: string
          scope_type: string
          updated_at?: string
          window_start?: string
        }
        Update: {
          blocked_until?: string | null
          call_count?: number
          created_at?: string
          last_decision?: string
          scope_key?: string
          scope_type?: string
          updated_at?: string
          window_start?: string
        }
        Relationships: []
      }
    }
    Views: {
      active_connections: {
        Row: {
          created_at: string | null
          deleted_at: string | null
          description: string | null
          id: string | null
          project_id: string | null
          source_id: string | null
          target_id: string | null
          title: string | null
          updated_at: string | null
        }
        Insert: {
          created_at?: string | null
          deleted_at?: string | null
          description?: string | null
          id?: string | null
          project_id?: string | null
          source_id?: string | null
          target_id?: string | null
          title?: string | null
          updated_at?: string | null
        }
        Update: {
          created_at?: string | null
          deleted_at?: string | null
          description?: string | null
          id?: string | null
          project_id?: string | null
          source_id?: string | null
          target_id?: string | null
          title?: string | null
          updated_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "connections_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "project_structure_audit"
            referencedColumns: ["project_id"]
          },
          {
            foreignKeyName: "connections_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "connections_source_project_fkey"
            columns: ["source_id", "project_id"]
            isOneToOne: false
            referencedRelation: "active_tasks"
            referencedColumns: ["id", "project_id"]
          },
          {
            foreignKeyName: "connections_source_project_fkey"
            columns: ["source_id", "project_id"]
            isOneToOne: false
            referencedRelation: "stage_null_recovery_diagnostics"
            referencedColumns: ["task_id", "project_id"]
          },
          {
            foreignKeyName: "connections_source_project_fkey"
            columns: ["source_id", "project_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id", "project_id"]
          },
          {
            foreignKeyName: "connections_target_project_fkey"
            columns: ["target_id", "project_id"]
            isOneToOne: false
            referencedRelation: "active_tasks"
            referencedColumns: ["id", "project_id"]
          },
          {
            foreignKeyName: "connections_target_project_fkey"
            columns: ["target_id", "project_id"]
            isOneToOne: false
            referencedRelation: "stage_null_recovery_diagnostics"
            referencedColumns: ["task_id", "project_id"]
          },
          {
            foreignKeyName: "connections_target_project_fkey"
            columns: ["target_id", "project_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id", "project_id"]
          },
        ]
      }
      active_tasks: {
        Row: {
          attachments: Json | null
          attention_meta: Json | null
          cognitive_load: string | null
          completed_at: string | null
          content: string | null
          created_at: string | null
          deleted_at: string | null
          due_date: string | null
          expected_minutes: number | null
          id: string | null
          order: number | null
          parent_id: string | null
          parking_meta: Json | null
          priority: string | null
          project_id: string | null
          rank: number | null
          short_id: string | null
          stage: number | null
          status: string | null
          tags: Json | null
          title: string | null
          updated_at: string | null
          wait_minutes: number | null
          x: number | null
          y: number | null
        }
        Insert: {
          attachments?: Json | null
          attention_meta?: Json | null
          cognitive_load?: string | null
          completed_at?: string | null
          content?: string | null
          created_at?: string | null
          deleted_at?: string | null
          due_date?: string | null
          expected_minutes?: number | null
          id?: string | null
          order?: number | null
          parent_id?: string | null
          parking_meta?: Json | null
          priority?: string | null
          project_id?: string | null
          rank?: number | null
          short_id?: string | null
          stage?: number | null
          status?: string | null
          tags?: Json | null
          title?: string | null
          updated_at?: string | null
          wait_minutes?: number | null
          x?: number | null
          y?: number | null
        }
        Update: {
          attachments?: Json | null
          attention_meta?: Json | null
          cognitive_load?: string | null
          completed_at?: string | null
          content?: string | null
          created_at?: string | null
          deleted_at?: string | null
          due_date?: string | null
          expected_minutes?: number | null
          id?: string | null
          order?: number | null
          parent_id?: string | null
          parking_meta?: Json | null
          priority?: string | null
          project_id?: string | null
          rank?: number | null
          short_id?: string | null
          stage?: number | null
          status?: string | null
          tags?: Json | null
          title?: string | null
          updated_at?: string | null
          wait_minutes?: number | null
          x?: number | null
          y?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "tasks_parent_project_fkey"
            columns: ["parent_id", "project_id"]
            isOneToOne: false
            referencedRelation: "active_tasks"
            referencedColumns: ["id", "project_id"]
          },
          {
            foreignKeyName: "tasks_parent_project_fkey"
            columns: ["parent_id", "project_id"]
            isOneToOne: false
            referencedRelation: "stage_null_recovery_diagnostics"
            referencedColumns: ["task_id", "project_id"]
          },
          {
            foreignKeyName: "tasks_parent_project_fkey"
            columns: ["parent_id", "project_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id", "project_id"]
          },
          {
            foreignKeyName: "tasks_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "project_structure_audit"
            referencedColumns: ["project_id"]
          },
          {
            foreignKeyName: "tasks_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      project_structure_audit: {
        Row: {
          active_tasks: number | null
          child_tasks: number | null
          content_equals_title: number | null
          last_task_update: string | null
          owner_id: string | null
          project_id: string | null
          stage_null: number | null
          title: string | null
        }
        Relationships: []
      }
      stage_null_recovery_diagnostics: {
        Row: {
          audit_preimage_candidates: number | null
          child_n: number | null
          child_stages: number[] | null
          evidence_class: string | null
          materialized_sig: boolean | null
          owner_id: string | null
          parent_id: string | null
          parent_stage: number | null
          project_id: string | null
          soft_deleted_stage_candidates: number | null
          task_id: string | null
          title: string | null
          updated_at: string | null
        }
        Relationships: [
          {
            foreignKeyName: "tasks_parent_project_fkey"
            columns: ["parent_id", "project_id"]
            isOneToOne: false
            referencedRelation: "active_tasks"
            referencedColumns: ["id", "project_id"]
          },
          {
            foreignKeyName: "tasks_parent_project_fkey"
            columns: ["parent_id", "project_id"]
            isOneToOne: false
            referencedRelation: "stage_null_recovery_diagnostics"
            referencedColumns: ["task_id", "project_id"]
          },
          {
            foreignKeyName: "tasks_parent_project_fkey"
            columns: ["parent_id", "project_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id", "project_id"]
          },
          {
            foreignKeyName: "tasks_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "project_structure_audit"
            referencedColumns: ["project_id"]
          },
          {
            foreignKeyName: "tasks_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
    }
    Functions: {
      inspect_attachment_cleanup_dead_letters: {
        Args: { p_limit?: number; p_after_updated_at?: string | null; p_after_object_path?: string | null }
        Returns: { bucket: string; object_path: string; owner_id: string; project_id: string; task_id: string; attempt_count: number; last_error: string | null; updated_at: string }[]
      }
      requeue_attachment_cleanup_dead_letter: {
        Args: { p_recovery_id: string; p_bucket: string; p_object_path: string; p_expected_updated_at: string; p_reason: string }
        Returns: Json
      }
      sync_rpc_replay_identity: {
        Args: { p_operation_id: string; p_user_id: string; p_payload: Json }
        Returns: Json
      }
      sync_apply_task_structure_keep_children_v1: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_get_task_structure_operation_v1: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_get_task_structure_operation_for_task_v1: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_read_task_structure_members_v1: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_restore_task_only_v1: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_get_task_structure_task_only_restore_v1: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_restore_task_structure_operation_v1: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_retry_offline_command_domain: {
        Args: { p_operation_id: string; p_identity: Json; p_digest: string }
        Returns: Json
      }
      append_task_attachment: {
        Args: { p_attachment: Json; p_task_id: string }
        Returns: boolean
      }
      apply_widget_black_box_action: {
        Args: {
          p_action: string
          p_device_id: string
          p_entry_id: string
          p_operation_id?: string
          p_origin_binding_generation: number
          p_user_id: string
        }
        Returns: Json
      }
      apply_widget_focus_action: {
        Args: {
          p_action: string
          p_action_now: string
          p_action_result: Json
          p_apply: boolean
          p_binding_generation: number
          p_device_id: string
          p_expected_updated_at: string
          p_focus_session_id: string
          p_next_session_state: Json
          p_operation_id: string
          p_task_id: string
          p_task_patch_id: string
          p_task_patch_kind: string
          p_task_patch_wait_minutes: number
          p_user_id: string
          p_wait_minutes: number
        }
        Returns: Json
      }
      apply_widget_black_box_action_for_instance: {
        Args: {
          p_action: string
          p_activation_id: string
          p_device_id: string
          p_entry_id: string
          p_instance_id: string
          p_operation_id: string
          p_origin_binding_generation: number
          p_user_id: string
        }
        Returns: Json
      }
      apply_widget_focus_action_for_instance: {
        Args: {
          p_action: string
          p_action_now: string
          p_action_result: Json
          p_activation_id: string
          p_binding_generation: number
          p_device_id: string
          p_expected_updated_at: string
          p_focus_session_id: string
          p_instance_id: string
          p_next_session_state: Json
          p_operation_id: string
          p_task_id: string
          p_task_patch_id: string
          p_task_patch_kind: string
          p_task_patch_wait_minutes: number
          p_user_id: string
          p_wait_minutes: number
        }
        Returns: Json
      }
      apply_widget_uninstall_instance_v2: {
        Args: {
          p_activation_id: string
          p_binding_generation: number
          p_device_id: string
          p_host_instance_id: string
          p_installation_id: string
          p_instance_id: string
          p_platform: string
          p_secret_hash: string
          p_token_hash: string
          p_user_id: string
        }
        Returns: Json
      }
      apply_widget_bootstrap_ticket_binding: {
        Args: {
          p_device_patch: Json
          p_instance: Json
          p_observed_device: Json
          p_ticket: Json
          p_user_id: string
        }
        Returns: Json
      }
      cleanup_widget_bootstrap_ticket_receipts: {
        Args: {
          p_limit?: number
        }
        Returns: number
      }
      inspect_widget_bootstrap_ticket: {
        Args: {
          p_ticket: Json
          p_user_id: string
        }
        Returns: Json
      }
      redeem_widget_bootstrap_context: {
        Args: {
          p_ticket: Json
          p_user_id: string
        }
        Returns: Json
      }
      widget_bootstrap_ticket_normalize: {
        Args: {
          p_ticket: Json
          p_user_id: string
        }
        Returns: Json
      }
      widget_bootstrap_ticket_resolve_device: {
        Args: {
          p_device_id: string
          p_installation_id: string
          p_lock: boolean
          p_secret_hash: string
        }
        Returns: Json
      }
      widget_bootstrap_ticket_uuid: {
        Args: {
          p_value: string
        }
        Returns: string
      }
      apply_widget_rotate_with_receipt: {
        Args: {
          p_binding_expires_at: string
          p_device_patch: Json
          p_expected_generation: number
          p_instance: Json
          p_observed_device: Json
          p_operation_id: string
          p_request_digest: string
          p_user_id: string
        }
        Returns: Json
      }
      widget_bootstrap_ticket_assert_device_snapshot: {
        Args: { p_ticket: Json; p_device: Json }
        Returns: Json
      }
      apply_widget_register_binding: {
        Args: {
          p_device_patch: Json
          p_instance?: Json
          p_observed_device: Json
          p_user_id: string
        }
        Returns: Json
      }
      apply_widget_uninstall_instance: {
        Args: {
          p_binding_generation: number
          p_device_id: string
          p_host_instance_id: string
          p_installation_id: string
          p_instance_id: string
          p_platform: string
          p_secret_hash: string
          p_token_hash: string
          p_user_id: string
        }
        Returns: Json
      }
      finalize_widget_summary_binding: {
        Args: {
          p_binding_generation: number
          p_capabilities: Json
          p_device_id: string
          p_host_instance_id: string
          p_installation_id: string
          p_instance_id: string
          p_platform: string
          p_require_null_token_hash: boolean
          p_secret_hash: string
          p_token_hash: string
          p_user_id: string
        }
        Returns: Json
      }
      archive_old_task_change_audit: {
        Args: { p_retention?: string }
        Returns: number
      }
      acquire_attachment_restore_hold: {
        Args: { p_owner_id: string; p_restore_run_id: string; p_tasks: Json }
        Returns: Json
      }
      release_attachment_restore_hold: {
        Args: { p_owner_id: string; p_restore_run_id: string; p_expected_digest: string; p_mode: string }
        Returns: Json
      }
      read_attachment_restore_hold: {
        Args: { p_owner_id: string; p_restore_run_id?: string | null; p_page_size?: number; p_cursor?: string | null }
        Returns: Json
      }
      attachment_object_delete_allowed: {
        Args: { p_bucket: string; p_path: string }
        Returns: boolean
      }
      attachment_object_paths: {
        Args: {
          p_active_only?: boolean
          p_attachments: Json
          p_owner_id: string
          p_project_id: string
          p_task_id: string
        }
        Returns: string[]
      }
      attachment_object_upload_allowed: {
        Args: { p_bucket: string; p_path: string }
        Returns: boolean
      }
      batch_get_tombstones: { Args: { p_project_ids: string[] }; Returns: Json }
      batch_upsert_tasks: {
        Args: { p_project_id: string; p_tasks: Json[] }
        Returns: number
      }
      claim_attachment_cleanup_jobs: {
        Args: { p_lease_seconds?: number; p_limit?: number }
        Returns: {
          attempt_count: number
          bucket: string
          claim_token: string
          object_path: string
        }[]
      }
      claim_attachment_scan_rescan: {
        Args: {
          p_file_id: string
          p_min_interval_seconds?: number
          p_stale_after_seconds?: number
          p_user_id: string
        }
        Returns: {
          claimed: boolean
          current_status: string
          reason: string
          retry_after_seconds: number
          token: string
        }[]
      }
      claim_due_attachment_scan_rescans: {
        Args: { p_limit?: number; p_stale_after_seconds?: number }
        Returns: {
          file_id: string
          token: string
          user_id: string
        }[]
      }
      claim_task_attachment_cleanup: {
        Args: {
          p_expected_updated_at: string
          p_jobs: Json
          p_project_id: string
          p_remaining_attachments: Json
          p_task_id: string
        }
        Returns: boolean
      }
      cleanup_cron_job_run_details: {
        Args: { p_max_age?: string }
        Returns: number
      }
      cleanup_deleted_attachments: {
        Args: { retention_days?: number }
        Returns: {
          deleted_count: number
          storage_paths: string[]
        }[]
      }
      cleanup_expired_scan_records: { Args: never; Returns: number }
      cleanup_old_deleted_connections: { Args: never; Returns: number }
      cleanup_old_deleted_tasks: { Args: never; Returns: number }
      cleanup_old_logs: { Args: never; Returns: number }
      cleanup_personal_retention_artifacts: { Args: never; Returns: Json }
      cleanup_widget_black_box_action_receipts: {
        Args: { p_batch_size?: number }
        Returns: number
      }
      cleanup_widget_focus_action_receipts: {
        Args: { p_batch_size?: number; p_retention?: string }
        Returns: number
      }
      cleanup_widget_operational_state: {
        Args: { p_batch_size?: number; p_retention?: string }
        Returns: Json
      }
      complete_attachment_cleanup_job: {
        Args: { p_bucket: string; p_claim_token: string; p_object_path: string }
        Returns: boolean
      }
      consume_transcription_quota: {
        Args: {
          p_audio_seconds?: number
          p_daily_limit: number
          p_usage_date: string
          p_user_id: string
        }
        Returns: Json
      }
      consume_widget_rate_limit: {
        Args: {
          p_block_seconds?: number
          p_max_calls: number
          p_scope_key: string
          p_scope_type: string
          p_window_seconds?: number
        }
        Returns: {
          allowed: boolean
          remaining_calls: number
          retry_after_seconds: number
        }[]
      }
      current_user_id: { Args: never; Returns: string }
      fail_attachment_cleanup_job: {
        Args: {
          p_bucket: string
          p_claim_token: string
          p_error: string
          p_object_path: string
        }
        Returns: boolean
      }
      get_accessible_project_probe: {
        Args: { p_project_id: string }
        Returns: {
          accessible: boolean
          project_id: string
          watermark: string | null
        }[]
      }
      get_all_projects_data: {
        Args: { p_since_timestamp?: string }
        Returns: Json
      }
      get_black_box_sync_watermark: { Args: never; Returns: string | null }
      get_connection_identity_capability: { Args: never; Returns: Json }
      get_dashboard_stats: { Args: never; Returns: Json }
      get_full_project_data: { Args: { p_project_id: string }; Returns: Json }
      get_project_sync_watermark: {
        Args: { p_project_id: string }
        Returns: string | null
      }
      get_projects_list: {
        Args: { p_limit?: number; p_offset?: number }
        Returns: Json
      }
      get_resume_recovery_probe: {
        Args: { p_project_id?: string }
        Returns: {
          active_accessible: boolean
          active_project_id: string | null
          active_watermark: string | null
          blackbox_watermark: string | null
          projects_watermark: string | null
          server_now: string | null
        }[]
      }
      get_server_time: { Args: never; Returns: string }
      get_user_projects_meta: {
        Args: { p_since_timestamp?: string }
        Returns: Json
      }
      get_user_projects_watermark: { Args: never; Returns: string | null }
      get_vault_secret: { Args: { p_name: string }; Returns: string }
      increment_routine_completion: {
        Args: {
          p_completion_id: string
          p_date_key: string
          p_routine_id: string
        }
        Returns: number
      }
      invoke_cleanup_attachments_worker: { Args: never; Returns: number }
      is_connection_tombstoned: {
        Args: { p_connection_id: string }
        Returns: boolean
      }
      is_task_tombstoned: { Args: { p_task_id: string }; Returns: boolean }
      list_project_heads_page: {
        Args: {
          p_after_project_id: string
          p_after_updated_at: string
          p_limit: number
          p_since: string
          p_until: string
        }
        Returns: {
          project_id: string
          updated_at: string
          version: number
        }[]
      }
      list_project_heads_since: {
        Args: { p_since?: string }
        Returns: {
          project_id: string
          updated_at: string
          version: number
        }[]
      }
      list_widget_notify_devices: {
        Args: {
          p_limit?: number
          p_user_id: string
        }
        Returns: {
          binding_generation: number
          capabilities: Json
          expires_at: string
          id: string
          installation_id: string
          push_token: string
        }[]
      }
      migrate_all_projects_to_v2: {
        Args: never
        Returns: {
          connections_migrated: number
          errors: string[]
          project_id: string
          project_title: string
          tasks_migrated: number
        }[]
      }
      migrate_project_data_to_v2: {
        Args: { p_project_id: string }
        Returns: {
          connections_migrated: number
          errors: string[]
          tasks_migrated: number
        }[]
      }
      purge_expired_sync_write_quarantine: { Args: never; Returns: number }
      purge_tasks: { Args: { p_task_ids: string[] }; Returns: number }
      purge_tasks_v2: {
        Args: { p_project_id: string; p_task_ids: string[] }
        Returns: number
      }
      purge_tasks_v3: {
        Args: { p_project_id: string; p_task_ids: string[] }
        Returns: Database["public"]["CompositeTypes"]["purge_result"]
        SetofOptions: {
          from: "*"
          to: "purge_result"
          isOneToOne: true
          isSetofReturn: false
        }
      }
      record_sync_write_quarantine: {
        Args: {
          p_client_git_sha: string
          p_client_origin: string
          p_entity_id: string
          p_entity_type: string
          p_operation_id: string
          p_payload: Json
          p_reason: string
          p_user_id: string
        }
        Returns: number
      }
      release_transcription_quota: {
        Args: { p_usage_id: string; p_user_id: string }
        Returns: Json
      }
      remove_task_attachment: {
        Args: { p_attachment_id: string; p_task_id: string }
        Returns: boolean
      }
      retire_attachment_objects: {
        Args: { p_objects: Json; p_owner_id: string; p_reason: string }
        Returns: Json
      }
      retire_attachment_objects_internal: {
        Args: { p_objects: Json; p_owner_id: string; p_reason: string }
        Returns: Json
      }
      safe_delete_tasks: {
        Args: { p_project_id: string; p_task_ids: string[] }
        Returns: number
      }
      set_data_safety_flag: {
        Args: { p_key: string; p_value: string }
        Returns: undefined
      }
      soft_delete_project: { Args: { p_project_id: string }; Returns: boolean }
      /** Tombstone rejection returns the original operation ID with both applied flags false. */
      sync_apply_offline_command: { Args: { payload: Json }; Returns: Json }
      sync_canonical_payload_digest: {
        Args: { p_payload: Json }
        Returns: string
      }
      sync_check_protocol: { Args: never; Returns: Json }
      sync_compare_command_version: {
        Args: { existing_version: Json; incoming_version: Json }
        Returns: number
      }
      sync_delete_project: { Args: { payload: Json }; Returns: Json }
      sync_delete_project__unguarded_20260628: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_delete_tasks: { Args: { payload: Json }; Returns: Json }
      sync_delete_tasks__unguarded_20260628: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_extract_local_updated: {
        Args: { entity_key: string; payload: Json }
        Returns: string
      }
      sync_get_offline_command_status: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_increment_routine_completion: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_increment_routine_completion__unguarded_20260628: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_offline_command_identity: {
        Args: { owner_user_id: string; payload: Json }
        Returns: Json
      }
      sync_pull_offline_commands: {
        Args: {
          p_after_device_id?: string
          p_after_logical?: number
          p_after_operation_id?: string
          p_after_physical_ms?: number
          p_limit?: number
        }
        Returns: {
          base_updated_at: string
          base_version: number
          command: string
          dependency_operation_ids: Json
          device_id: string
          entity_id: string
          entity_type: string
          envelope: Json
          field_versions: Json
          installation_id: string
          intent: Json
          logical_clock_logical: number
          logical_clock_physical_ms: number
          normalized_result_patch: Json
          operation_id: string
          received_at: string
          status: string
          user_id: string
        }[]
      }
      sync_pull_offline_projections: {
        Args: never
        Returns: {
          entity_id: string
          entity_type: string
          field_versions: Json
          fields: Json
          tombstone: Json
          updated_at: string
        }[]
      }
      sync_pull_offline_projections_v2: {
        Args: never
        Returns: {
          entity_id: string
          entity_type: string
          field_versions: Json
          fields: Json
          restore_version: Json
          tombstone: Json
          updated_at: string
          user_id: string
        }[]
      }
      sync_resolve_operation_replay: {
        Args: { p_operation_id: string; p_payload: Json; p_user_id: string }
        Returns: Json
      }
      sync_rpc_replay_payload_digest: {
        Args: { p_payload: Json }
        Returns: string
      }
      sync_task_changed_fields: {
        Args: { p_task: Json; p_task_id: string }
        Returns: Json
      }
      sync_upsert_blackbox_entry: { Args: { payload: Json }; Returns: Json }
      sync_upsert_blackbox_entry__unguarded_20260628: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_upsert_connection: { Args: { payload: Json }; Returns: Json }
      sync_upsert_connection__unguarded_20260628: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_upsert_focus_session: { Args: { payload: Json }; Returns: Json }
      sync_upsert_project: { Args: { payload: Json }; Returns: Json }
      sync_upsert_project__unguarded_20260628: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_upsert_routine_task: { Args: { payload: Json }; Returns: Json }
      sync_upsert_task: { Args: { payload: Json }; Returns: Json }
      sync_upsert_task__unguarded_20260628: {
        Args: { payload: Json }
        Returns: Json
      }
      sync_upsert_user_preferences: { Args: { payload: Json }; Returns: Json }
      user_accessible_project_ids: { Args: never; Returns: string[] }
      user_has_project_access: {
        Args: { p_project_id: string }
        Returns: boolean
      }
      user_is_project_owner: {
        Args: { p_project_id: string }
        Returns: boolean
      }
      widget_summary_fetch: {
        Args: { p_preview_limit?: number; p_today: string; p_user_id: string }
        Returns: Json
      }
      widget_summary_wave1: {
        Args: { p_preview_limit?: number; p_today: string; p_user_id: string }
        Returns: Json
      }
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      purge_result: {
        purged_count: number | null
        attachment_paths: string[] | null
      }
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  graphql_public: {
    Enums: {},
  },
  public: {
    Enums: {},
  },
} as const