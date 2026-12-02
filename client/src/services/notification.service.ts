import api from './api';

export interface AppNotification {
  id: string;
  title: string;
  message: string;
  type: string;
  link: string | null;
  isRead: boolean;
  createdAt: string;
}

export interface NotificationListResponse {
  unreadCount: number;
  notifications: AppNotification[];
}

export const notificationService = {
  async list(limit = 30): Promise<NotificationListResponse> {
    const { data } = await api.get<NotificationListResponse>('/notifications', { params: { limit } });
    return data;
  },

  async markRead(id: string): Promise<void> {
    await api.post(`/notifications/${id}/read`);
  },

  async markAllRead(): Promise<void> {
    await api.post('/notifications/read-all');
  },
};
