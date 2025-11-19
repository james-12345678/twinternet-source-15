import React from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { useFollowUpHub } from '@/hooks/use-followup-hub';

const FollowUpHubConnector: React.FC = () => {
  const { user } = useAuth();
  const token = typeof window !== 'undefined' ? localStorage.getItem('auth_token') : null;
  useFollowUpHub(Boolean(user), token);
  return null;
};

export default FollowUpHubConnector;
