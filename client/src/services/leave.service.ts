import api from './api';

export interface ProbationEmployee {
  employeeId: string;
  employeeCode: string;
  name: string;
  designation: string | null;
  joiningDate: string | null;
  probationEnds: string;
  daysRemaining: number;
}

export interface ProbationStatus {
  inProbation: boolean;
  probationEnds: string | null;
  daysRemaining: number;
}

export interface LeaveTypeItem {
  id: string;
  name: string;
  displayName: string;
  description: string | null;
  code: string;
  classification: string;
  isHalfDayAllowed: boolean;
  // Organisation-wide policy: annual entitlement plus the two exception flags.
  annualEntitlementDays: number;
  isUnlimited: boolean;
  appliesToBoardLevel: boolean;
  policy: {
    id: string;
    annualEntitlementDays: number;
    accrualFrequency: string;
    carryForwardEnabled: boolean;
    maxConsecutiveDays: number | null;
    minDaysBeforeApply: number;
  } | null;
}

export interface LeaveBalanceItem {
  id: string;
  leaveTypeId: string;
  name: string;
  displayName: string;
  code: string;
  classification: string;
  isUnlimited?: number | boolean;
  appliesToBoardLevel?: number | boolean;
  openingBalance: number;
  accruedBalance: number;
  usedBalance: number;
  reservedBalance: number;
  availableBalance: number;
  year?: number;
  // Set by the balances endpoint: 1 when the employee has a leave_balances
  // row for this type (in the current year / any year). Used by the
  // Apply Leave screen to offer only the types configured for this
  // employee instead of every active leave type. MySQL returns these as
  // 0/1 numbers — coerce with Number() before comparing.
  hasBalance?: number | boolean;
  configured?: number | boolean;
  // Legacy aliases for compatibility
  leaveTypeName?: string;
  leaveTypeCode?: string;
}

export interface LeaveTileRequest {
  id: string;
  employeeId: string;
  employeeCode?: string | null;
  employeeName?: string | null;
  type?: string | null;
  leaveTypeName?: string | null;
  leaveTypeCode?: string | null;
  status: string;
  startDate: string;
  endDate: string;
  isHalfDay?: boolean;
  totalDays?: number;
  reason?: string | null;
}

export interface LeaveTile {
  key: string;
  code: string;
  name: string;
  total: number;
  pending: number;
  approved: number;
  rejected: number;
  requests: LeaveTileRequest[];
}

export interface LeaveTiles {
  year: number;
  month: number;
  day: number | null;
  tiles: LeaveTile[];
}

export interface LeaveRequestItem {
  id: string;
  leaveTypeId?: string;
  leaveTypeName?: string;
  leaveTypeCode?: string;
  type?: string;
  employeeName?: string;
  employeeCode?: string;
  startDate: string;
  endDate: string;
  isHalfDay: boolean;
  halfDayPeriod: string | null;
  totalDays: number;
  reason: string;
  status: string;
  reviewComment: string | null;
  reviewedAt: string | null;
  createdAt: string;
}

export const leaveService = {
  // Employee: Get my balances
  async getMyBalances(): Promise<LeaveBalanceItem[]> {
    const { data } = await api.get<LeaveBalanceItem[]>('/leaves/balance');
    return data;
  },

  // Employee: Get my requests
  async getMyRequests(page = 1, status?: string): Promise<{ requests: LeaveRequestItem[]; pagination: Record<string, unknown> }> {
    const { data } = await api.get('/leaves/my-requests', { params: { page, ...(status ? { status } : {}) } });
    return data;
  },

  // Employee: Submit leave request
  async createRequest(payload: {
    leaveTypeId: string;
    startDate: string;
    endDate: string;
    isHalfDay?: boolean;
    halfDayPeriod?: 'FIRST_HALF' | 'SECOND_HALF' | null;
    reason: string;
  }): Promise<LeaveRequestItem> {
    const { data } = await api.post<LeaveRequestItem>('/leaves', payload);
    return data;
  },

  // Employee: Cancel leave request
  async cancelRequest(requestId: string): Promise<{ id: string; status: string }> {
    const { data } = await api.post<{ id: string; status: string }>(`/leaves/${requestId}/cancel`);
    return data;
  },

  // Employee: Get request detail
  async getRequestDetail(requestId: string): Promise<LeaveRequestItem> {
    const { data } = await api.get<LeaveRequestItem>(`/leaves/${requestId}`);
    return data;
  },

  // Any authenticated: Get active leave types for application
  async getActiveLeaveTypes(): Promise<LeaveTypeItem[]> {
    const { data } = await api.get<LeaveTypeItem[]>('/leaves/types');
    return data;
  },

  // HR/Super-Admin: active employees inside their 6-month probation window.
  async getProbationList(): Promise<{ inProbation: number; employees: ProbationEmployee[] }> {
    const { data } = await api.get<{ inProbation: number; employees: ProbationEmployee[] }>('/leaves/probation');
    return data;
  },

  // Employee: own probation status (banner on the dashboard).
  async getMyProbation(): Promise<ProbationStatus> {
    const { data } = await api.get<ProbationStatus>('/leaves/my-probation');
    return data;
  },

  // HR/Admin/SuperAdmin: Get pending leave requests
  async getPendingRequests(): Promise<LeaveRequestItem[]> {
    const { data } = await api.get<LeaveRequestItem[]>('/leaves/pending');
    return data;
  },

  // HR/Admin: leave-type tiles for a month or a single day, with drill-down
  // request lists attached to each tile.
  async getTiles(params: { year: number; month: number; day?: number }): Promise<LeaveTiles> {
    const { data } = await api.get<LeaveTiles>('/leaves/tiles', {
      params: { day: params.day || 0 },
    });
    return data;
  },

  // HR/Admin/SuperAdmin: Get all leave requests
  async getAllRequests(params?: { page?: number; status?: string; employeeId?: string }): Promise<{ requests: LeaveRequestItem[]; pagination: Record<string, unknown> }> {
    const { data } = await api.get('/leaves/all', { params });
    return data;
  },

  // HR/Admin/SuperAdmin: Get employee balances
  async getEmployeeBalances(employeeId: string): Promise<LeaveBalanceItem[]> {
    const { data } = await api.get<LeaveBalanceItem[]>(`/leaves/employee/${employeeId}/balances`);
    return data;
  },

  // HR/Admin/SuperAdmin: Approve leave request
  async approveRequest(requestId: string, reviewComment = ''): Promise<{ id: string; status: string }> {
    const { data } = await api.post<{ id: string; status: string }>(`/leaves/${requestId}/approve`, { reviewComment });
    return data;
  },

  // HR/Admin/SuperAdmin: Reject leave request
  async rejectRequest(requestId: string, reviewComment: string): Promise<{ id: string; status: string }> {
    const { data } = await api.post<{ id: string; status: string }>(`/leaves/${requestId}/reject`, { reviewComment });
    return data;
  },

  // HR/Admin/SuperAdmin: Update applied days on a leave request & reconcile balance
  async updateRequestDays(requestId: string, totalDays: number): Promise<LeaveRequestItem> {
    const { data } = await api.patch<LeaveRequestItem>(`/leaves/${requestId}/days`, { totalDays });
    return data;
  },

  // Admin/HR/SuperAdmin: List all leave types
  async getAllLeaveTypes(): Promise<LeaveTypeItem[]> {
    const { data } = await api.get<LeaveTypeItem[]>('/leave-types');
    return data;
  },

  // Admin/HR/SuperAdmin: Create leave type
  async createLeaveType(payload: Record<string, unknown>): Promise<{ id: string; name: string; displayName: string; code: string }> {
    const { data } = await api.post('/leave-types', payload);
    return data;
  },

  // Admin/HR/SuperAdmin: populate the year's balances for every active
  // employee at once (organisation-wide "configure the system" action).
  async populateYearlyBalances(year?: number): Promise<{ year: number; employees: number; processed: number; failed: number }> {
    const { data } = await api.post('/leaves/populate-yearly', { year });
    return data;
  },

  // Admin/HR/SuperAdmin: Update leave type
  async updateLeaveType(id: string, payload: Record<string, unknown>): Promise<{ id: string; displayName: string }> {
    const { data } = await api.put(`/leave-types/${id}`, payload);
    return data;
  },

  // Admin/HR/SuperAdmin: Delete leave type (SuperAdmin only)
  async deleteLeaveType(id: string): Promise<{ success: boolean }> {
    const { data } = await api.delete(`/leave-types/${id}`);
    return data;
  },

  // Initialize balances for an employee
  async initializeBalances(employeeId: string): Promise<Record<string, unknown>> {
    const { data } = await api.post(`/leaves/employee/${employeeId}/initialize`);
    return data;
  },

  async adjustBalance(payload: {
    employeeId: string;
    leaveTypeId: string;
    year?: number;
    openingBalance?: number;
    usedBalance?: number;
    reason?: string;
  }): Promise<{ employeeId: string; leaveTypeId: string; year: number; openingBalance: number; usedBalance: number; availableBalance: number }> {
    const { data } = await api.put('/leaves/balances/adjust', payload);
    return data;
  },

  // Process monthly accrual
  async processMonthlyAccrual(): Promise<Record<string, unknown>> {
    const { data } = await api.post('/leaves/accrual/monthly');
    return data;
  },

  // Year-end carry-forward
  async runCarryForward(fromYear: number, toYear: number, maxCarryForward: number): Promise<{ fromYear: number; toYear: number; recordsUpdated: number; totalDaysCarried: number }> {
    const { data } = await api.post('/leaves/carry-forward', { fromYear, toYear, maxCarryForward });
    return data;
  },
};
