/**
 * Practice system type definitions
 * 
 * This file contains comprehensive TypeScript interfaces and types for the practice system,
 * including core practice interfaces, request/response types, and service method parameters.
 * Based on practice-api-v1.md specification.
 */

import { Request, Response } from 'express';
import type { AllowedPracticeTimePeriod } from '../utils/practice-time-periods';

// Core enums and basic types - 基於 Prisma schema
export type PracticeStatus = 'draft' | 'not_started' | 'active' | 'completed' | 'archived';
export type CheckInMood = 'give_up' | 'frustrated' | 'bored' | 'neutral' | 'good' | 'happy';
export type PracticeTimePeriod = AllowedPracticeTimePeriod;
export type SortField = 'createdAt' | 'updatedAt' | 'likeCount';
export type SortOrder = 'asc' | 'desc';
export type EventType = 'practice';

// @deprecated - 以下類型保留向後兼容，但已不在 DB schema 中使用
export type ContentType = 'book' | 'video' | 'articles' | 'podcast' | 'course' | 'custom' | 'other';
export type DailyGoalType = 'time' | 'completion' | 'amount';

/** @deprecated - DailyGoal 已不在 DB schema 中使用 */
export interface DailyGoal {
  type: DailyGoalType;
  timeMinutes?: number;
  amount?: number;
  unit?: string;
}

// Practice resource interface
export interface PracticeResource {
  id: number;
  name: string;
  url?: string;
}

import { UserSimpleInfo } from './common.types';

// Practice progress configuration
export interface PracticeProgressConfig {
  frequencyMinDays: number;
  frequencyMaxDays: number;
  durationDays: number;
}

// Practice resource response interface
export interface PracticeResourceEntity {
  relevantDate?: string | null;
  id: string;
  name: string;
  url?: string;
  /** 指定第幾天使用（1 = 開始日當天；null 代表整段實踐期間皆可使用） */
  dayNumber?: number | null;
  /** 教練加入的資源（本期草稿由模板帶入），學員不可移除或修改 */
  isLocked?: boolean;
}

// Core practice entity interface - 基於 Prisma schema practices 表
export interface PracticeEntity {
  expectedOutcome?: string;
  expectedOutcomeShared?: boolean;
  isCohortPractice?: boolean;
  /** 場次來源實踐不可複製，包含已解除場次關聯的實踐（只在詳情回傳） */
  isCopyRestricted?: boolean;
  id: string;
  title: string;
  /** 是否為共同挑戰實踐（名稱／期間／隱私鎖定、不可複製；只在詳情回傳） */
  isChallenge?: boolean;
  /** 燈塔場次實踐：隱私由場次統一設定，學員不可修改（只在詳情回傳） */
  isCohortPrivacyLocked?: boolean;
  practiceAction?: string;
  startDate?: string;
  endDate?: string;
  durationDays?: number;
  frequencyMinDays?: number;
  frequencyMaxDays?: number;
  sessionDurationMinutes?: number;
  practiceTimePeriods: string[];
  otherContext?: string;
  status: PracticeStatus;
  hasResources: boolean;
  resources?: PracticeResourceEntity[];
  progressPercentage?: number;
  firstCheckinAt?: string;
  lastCheckinAt?: string;
  checkInCount: number;
  themeColor?: string;
  createdAt: string;
  updatedAt?: string;
  user: UserSimpleInfo;
  tags: string[];
  privacyStatus: string;
  stats: {
    likeCount: number;
    viewCount: number;
    favoriteCount: number;
    shareCount: number;
    commentCount: number;
  };
  checkIns?: CheckInEntity[];
  /** 使用者的實踐反思文字（DB 欄位已存在，供總結頁顯示） */
  reflection?: string;
  /** 「接下來我想」文字，實踐總結頁使用 */
  nextIntent?: string;
  /** 使用者精選的打卡 ID 列表，實踐總結頁使用 */
  selectedCheckInIds?: string[];
  /** 使用者對 AI 洞察的回饋 */
  insightFeedback?: { type: 'positive' | 'negative'; reasons?: string[] } | null;
  /** 打卡筆記平均字數，實踐總結頁使用 */
  avgWords?: number;
}

// Check-in entity interface - 基於 Prisma schema practice_checkins 表
export interface CheckInEntity {
  id: number;
  practiceId: number;
  userId: number;
  checkinDate: string;
  mood?: CheckInMood;
  note?: string;
  imageUrls: string[];
  ogImageUrl: string | null;
  tags: string[];
  /** 累計瀏覽數（同一使用者 24h 內只計一次） */
  viewCount: number;
  createdAt: string;
  updatedAt?: string;
}

// Check-in response with encouragement message
export interface CheckInResponseWithEncouragement extends CheckInEntity {
  encouragement: string;
  practiceProgressPercentage: number;
  practiceStatus: PracticeStatus;
  isFirstCheckIn: boolean;
  hasReachedTarget: boolean;
}

// 從統一響應類型文件導入
import type {
  PaginationInfo
} from './api-response.types';

// Practice statistics interface
export interface PracticeStats {
  totalPractices: number;
  activePractices: number;
  completedPractices: number;
  totalCheckIns: number;
  averageStreak: number;
  maxStreak: number;
}

// Request interfaces - 基於 Prisma schema practices 表
export interface CreatePracticeRequest {
  title: string;
  practiceAction?: string;
  startDate?: string;
  durationDays?: number;
  frequencyMinDays?: number;
  frequencyMaxDays?: number;
  sessionDurationMinutes?: number;
  practiceTimePeriods?: PracticeTimePeriod[];
  otherContext?: string;
  tags?: string[];
  resources?: Array<{
    name: string;
    url?: string;
    dayNumber?: number | null;
  }>;
  isDraft?: boolean;
  privacyStatus?: 'private' | 'public' | 'delayed';
  /** 模版 ID（external_id），用於追蹤模版使用情況 */
  templateId?: string;
  /** 建立來源 */
  creationMethod?: 'self_created' | 'copied' | 'action_generator';
}

/** 拆段批次建立請求（daodaoedu/daodao#141）：2–3 段依序、日期接續 */
export interface BatchCreatePracticeRequest {
  segments: CreatePracticeRequest[];
}

/** 拆段批次建立結果：與送出順序一致 */
export interface BatchCreatePracticesResult {
  practices: PracticeEntity[];
}

export interface UpdatePracticeRequest {
  expectedOutcome?: string | null;
  expectedOutcomeShared?: boolean;
  title?: string;
  practiceAction?: string;
  startDate?: string;
  durationDays?: number;
  frequencyMinDays?: number;
  frequencyMaxDays?: number;
  sessionDurationMinutes?: number;
  practiceTimePeriods?: PracticeTimePeriod[];
  otherContext?: string;
  tags?: string[];
  resources?: Array<{
    id?: string;
    relevantDate?: string | null;
    dayNumber?: number | null;
    name: string;
    url?: string;
  }>;
  status?: PracticeStatus;
  privacyStatus?: 'private' | 'public' | 'delayed';
  isDraft?: boolean;
}

// Check-in request - 基於 Prisma schema practice_checkins 表
export interface CheckInRequest {
  mood?: CheckInMood;
  note?: string;
  imageUrls?: string[];
  ogImageUrl?: string | null;
  tags?: string[];
}

export interface CreateCheckInRequest {
  mood?: CheckInMood;
  note?: string;
  imageUrls?: string[];
  ogImageUrl?: string | null;
  tags?: string[];
}

// 打卡請求介面（含圖片檔案）
// 用於 FormData 統一提交方案
export interface CreateCheckInWithFilesRequest {
  mood?: CheckInMood;
  note?: string;
  ogImageUrl?: string | null;
  tags?: string[];
  imageFiles: Express.Multer.File[];
}

// Event request interfaces
export interface ViewEventRequest {
  entityId: number;
  entityType: string;
  duration?: number;
  referrer?: string;
  metadata?: Record<string, unknown>;
}

export interface ClickEventRequest {
  entityId: number;
  entityType: string;
  clickType: string;
  clickTarget?: string;
  clickPosition?: string;
  metadata?: Record<string, unknown>;
}

export interface ShareEventRequest {
  entityId: number;
  entityType: string;
  platform?: string;
  shareUrl?: string;
  shareTitle?: string;
  shareContent?: string;
  metadata?: Record<string, unknown>;
}

export interface FavoriteEventRequest {
  entityId: number;
  entityType: string;
}

// Query parameter interfaces
export interface PracticeQueryParams {
  /** Authenticated requester, supplied by controllers, never from query parameters. */
  commentViewer?: { id: number; role: string };
  page?: number;
  limit?: number;
  search?: string;
  contentType?: string;
  status?: string;
  userId?: number;
  sortBy?: SortField;
  sortOrder?: SortOrder;
  excludePrivate?: boolean;
  /** 排除非公開實踐：private 全排除，delayed + 未完成也排除 */
  excludeNonPublic?: boolean;
  /** 依隱私狀態篩選（admin 用）：private / public / delayed */
  privacyStatus?: string;
  /** status='all' 時是否連 archived 一併回傳（admin 用） */
  includeArchived?: boolean;
}

export interface CheckInQueryParams {
  page?: number;
  limit?: number;
  startDate?: string;
  endDate?: string;
  mood?: string;
}

export interface MyPracticesQueryParams extends PracticeQueryParams {
  status: string; // 'all' | 'draft' | 'not_started' | 'active' | 'completed' | 'archived'
}

// Event interfaces
export interface EventViewRequest {
  entityType: 'practice';
  entityId: number;
  duration?: number;
}

export interface EventClickRequest {
  entityType: 'practice';
  entityId: number;
  clickPosition?: string;
}

export interface EventShareRequest {
  entityType: 'practice';
  entityId: number;
  shareChannel: string;
}

export interface EventFavoriteRequest {
  entityType: 'practice';
  entityId: number;
}

export interface ReactionRequest {
  reactionType: string;
}

// Service parameter interfaces
export interface CreatePracticeParams extends CreatePracticeRequest {
  userId: number;
}

export interface UpdatePracticeParams {
  practiceId: number;
  userId: number;
  updates: UpdatePracticeRequest;
}

export interface DeletePracticeParams {
  practiceId: number;
  userId: number;
}

export interface GetPracticesParams {
  queryParams: PracticeQueryParams;
  currentUserId?: number;
}

export interface GetPracticeDetailParams {
  practiceId: number;
  include?: string;
  currentUserId?: number;
}

export interface CreateCheckInParams extends CheckInRequest {
  practiceId: number;
  userId: number;
}

export interface GetCheckInsParams {
  practiceId: number;
  queryParams: CheckInQueryParams;
  currentUserId?: number;
}

export interface ToggleLikeParams {
  practiceId: number;
  userId: number;
  reactionType: string;
}

export interface RecordEventParams {
  eventData: EventViewRequest | EventClickRequest | EventShareRequest | EventFavoriteRequest;
  userId?: number;
  sessionId?: string;
}

// Database interfaces (Prisma model types)
export interface DatabasePractice {
  id: number;
  external_id: string | null;
  user_id: number;
  title: string;
  content_type: string;
  custom_content_type: string | null;
  total_amount: number;
  current_progress: number;
  start_date: Date | null;
  daily_goal_type: string;
  daily_goal_time_minutes: number | null;
  daily_goal_amount: number | null;
  daily_goal_unit: string | null;
  practice_action: string | null;
  status: string;
  has_resources: boolean;
  streak: number;
  max_streak: number;
  last_checkin_date: Date | null;
  created_at: Date | null;
  updated_at: Date | null;
  deleted_at: Date | null;
  users: {
    id: number;
    nickname: string | null;
    external_id: string | null;
    contacts: {
      photo_url: string | null;
    } | null;
    user_positions?: Array<{
      position: {
        name: string;
      };
    }>;
  };
}

export interface DatabaseCheckIn {
  id: number;
  practice_id: number;
  user_id: number;
  checkin_date: Date;
  mood: string | null;
  note: string | null;
  image_urls: string[];
  og_image_url: string | null;
  created_at: Date | null;
  updated_at: Date | null;
}

// Service interface definitions
export interface PracticeServiceInterface {
  findAll(params: GetPracticesParams): Promise<{ practices: PracticeEntity[]; pagination: PaginationInfo }>;
  findById(params: GetPracticeDetailParams): Promise<PracticeEntity>;
  create(params: CreatePracticeParams): Promise<{ practice: PracticeEntity; resources: PracticeResource[] }>;
  update(params: UpdatePracticeParams): Promise<PracticeEntity>;
  delete(params: DeletePracticeParams): Promise<{ message: string }>;
  findUserPractices(userId: number, queryParams: MyPracticesQueryParams): Promise<{ practices: PracticeEntity[]; pagination: PaginationInfo }>;
  getUserStats(userId: number): Promise<PracticeStats>;
}

export interface CheckInServiceInterface {
  createCheckIn(params: CreateCheckInParams): Promise<CheckInEntity>;
  getCheckIns(params: GetCheckInsParams): Promise<{ checkIns: CheckInEntity[]; pagination: PaginationInfo }>;
  calculateStreak(practiceId: number, userId: number, date: Date): Promise<number>;
  updatePracticeProgress(practiceId: number, progress: number): Promise<void>;
}

export interface InteractionServiceInterface {
  toggleLike(params: ToggleLikeParams): Promise<{ isLiked: boolean; likeCount: number }>;
  recordShare(params: RecordEventParams): Promise<void>;
  toggleFavorite(params: EventFavoriteRequest & { userId: number }): Promise<{ isFavorited: boolean }>;
  recordView(params: RecordEventParams): Promise<void>;
  recordClick(params: RecordEventParams): Promise<void>;
}

// Controller interface definitions
export interface PracticeControllerInterface {
  list(req: Request, res: Response): Promise<void>;
  get(req: Request, res: Response): Promise<void>;
  create(req: Request, res: Response): Promise<void>;
  update(req: Request, res: Response): Promise<void>;
  delete(req: Request, res: Response): Promise<void>;
  checkIn(req: Request, res: Response): Promise<void>;
  getCheckIns(req: Request, res: Response): Promise<void>;
  like(req: Request, res: Response): Promise<void>;
  unlike(req: Request, res: Response): Promise<void>;
  getMyPractices(req: Request, res: Response): Promise<void>;
  getMyStats(req: Request, res: Response): Promise<void>;
}

export interface EventControllerInterface {
  recordView(req: Request, res: Response): Promise<void>;
  recordClick(req: Request, res: Response): Promise<void>;
  recordShare(req: Request, res: Response): Promise<void>;
  recordFavorite(req: Request, res: Response): Promise<void>;
  removeFavorite(req: Request, res: Response): Promise<void>;
}

// Error types
export type PracticeErrorType =
  | 'PRACTICE_NOT_FOUND'
  | 'CHECKIN_NOT_FOUND'
  | 'DUPLICATE_CHECKIN'
  | 'PERMISSION_DENIED'
  | 'INVALID_PRACTICE_STATUS'
  | 'INVALID_PROGRESS_AMOUNT'
  | 'VALIDATION_ERROR'
  | 'DATABASE_ERROR';

export interface PracticeError {
  type: PracticeErrorType;
  message: string;
  details?: Record<string, unknown>;
}

// Permission checking result interface
export interface PracticePermissionResult {
  canView: boolean;
  canEdit: boolean;
  canDelete: boolean;
  canCheckIn: boolean;
  reason?: string;
}

// Transform options
export interface PracticeTransformOptions {
  includeResources?: boolean;
  includeStats?: boolean;
  includeUserDetails?: boolean;
  currentUserId?: number;
}

// Bulk operations interfaces
export interface BulkPracticeOperationParams {
  practiceIds: number[];
  userId: number;
  operation: 'delete' | 'update_status' | 'archive';
  status?: PracticeStatus;
}

// Search and filter interfaces
export interface PracticeSearchOptions {
  query?: string;
  contentTypes?: ContentType[];
  tags?: string[];
  userId?: string;
  status?: PracticeStatus[];
  dateRange?: {
    start: string;
    end: string;
  };
}

// Analytics interfaces
export interface PracticeAnalytics {
  totalViews: number;
  totalLikes: number;
  totalShares: number;
  totalFavorites: number;
  engagementRate: number;
  averageCheckInFrequency: number;
  completionRate: number;
}

export interface CheckInAnalytics {
  totalCheckIns: number;
  averageProgress: number;
  moodDistribution: Record<CheckInMood, number>;
  streakAnalysis: {
    current: number;
    maximum: number;
    average: number;
  };
}

// Export all types - following codebase patterns
